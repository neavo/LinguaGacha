import type { AgentImageHost } from "../../shared/agent-image";
import type { PDFHost } from "../../shared/pdf";
import type { ImageTextHost } from "../../shared/image-text";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import type { AppLanguage } from "../../domain/app-language";
import {
  normalize_log_error,
  sanitize_log_error_context,
  to_log_error,
  type LogErrorContextInput,
} from "../../shared/error";
import type { LocaleKey } from "../../shared/i18n";
import type {
  BackendRuntimeDiagnosticLevel,
  BackendRuntimeHostOperation,
  BackendRuntimeMainMessage,
  BackendRuntimeReady,
  BackendRuntimeResult,
  BackendRuntimeWorkerMessage,
} from "../../shared/backend-runtime";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/** Electron main 对 Backend Runtime worker 的单生命周期控制端；退出后不重启或回退同进程。 */
export class BackendRuntimeClient {
  private worker: Worker | null = null;
  private readonly host_controllers = new Map<string, AbortController>();
  private readonly pending = new Map<string, PendingRequest>(); // requestId 隔离并发控制响应
  private start_promise: Promise<BackendRuntimeReady> | null = null; // 固化单次启动结果，禁止复用实例重启
  private start_reject: ((error: Error) => void) | null = null; // worker 提前退出时结算尚未 ready 的 start
  private ready = false; // 只有 ready 后退出才属于应用运行期故障
  private stop_promise: Promise<void> | null = null; // 重复停止等待同一次资源清理
  private stopped = false; // 主动停止或启动失败后，抑制意外退出回调
  private exit_handled = false; // error 与 exit 可能连续到达，只允许结算一次

  /** 构造时固定单个 worker 生命周期所需的 Electron main 宿主端口。 */
  public constructor(
    private readonly options: {
      workerEntryUrl: URL;
      defaultAppLanguage: AppLanguage;
      appRoot: string; // 安装根与便携 userdata 语义原样交给 Backend
      builtinRoot: string; // 真实内置资源根必须显式跨线程传递
      workspaceRuntimeDirectory: string; // 当前版本的工作区包与只读资源根
      fontsDirectory: string; // 应用随附字体，Agent 工作区只读引用
      pdfHost?: PDFHost;
      imageTextHost?: ImageTextHost;
      imageHost: AgentImageHost;
      resolveProxy: (url: string) => Promise<string>;
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (defaultName: string) => Promise<string | null>;
      onUnexpectedExit: (error: Error) => void;
    },
  ) {}

  /** 创建 worker 并等待 ready；启动失败直接拒绝，不提供同进程降级路径。 */
  public start(): Promise<BackendRuntimeReady> {
    if (this.start_promise !== null) return this.start_promise;
    this.ready = false;
    this.stopped = false;
    this.exit_handled = false;
    const worker = new Worker(this.options.workerEntryUrl, {
      workerData: {
        appRoot: this.options.appRoot,
        defaultAppLanguage: this.options.defaultAppLanguage,
        builtinRoot: this.options.builtinRoot,
        workspaceRuntimeDirectory: this.options.workspaceRuntimeDirectory,
        fontsDirectory: this.options.fontsDirectory,
      },
    });
    this.worker = worker;
    this.start_promise = new Promise<BackendRuntimeReady>((resolve, reject) => {
      this.start_reject = reject;
      const on_start_message = (message: BackendRuntimeWorkerMessage): void => {
        if (message.type === "ready") {
          worker.off("message", on_start_message);
          this.ready = true;
          this.start_reject = null;
          resolve(message.data);
        } else if (message.type === "start_failed") {
          worker.off("message", on_start_message);
          this.stopped = true;
          this.start_reject = null;
          reject(to_error(message.error));
        }
      };
      worker.on("message", on_start_message);
    });
    worker.on("message", (message: BackendRuntimeWorkerMessage) => this.handle_message(message));
    worker.on("error", (error) => this.handle_exit(to_error(error)));
    worker.on("exit", (code) => {
      // 主动 stop 期间也必须拒绝尚未收到 response 的请求，否则退出流程会永久等待。
      this.handle_exit(new Error(`Backend runtime worker exited: ${code.toString()}.`));
    });
    return this.start_promise;
  }

  /** 请求 worker 完整释放 Backend 资源，随后终止线程句柄。 */
  public stop(): Promise<void> {
    if (this.stop_promise !== null) return this.stop_promise;
    const worker = this.worker;
    if (worker === null || this.stopped) return Promise.resolve();
    this.stopped = true;
    this.stop_promise = (async () => {
      try {
        await this.request({ type: "stop", requestId: randomUUID() });
      } finally {
        for (const controller of this.host_controllers.values()) controller.abort();
        this.host_controllers.clear();
        try {
          await worker.terminate();
        } finally {
          this.worker = null;
        }
      }
    })();
    return this.stop_promise;
  }

  /** 从 Backend 所有的设置服务读取当前应用语言。 */
  public async readAppLanguage(): Promise<AppLanguage> {
    return (await this.request({
      type: "read_app_language",
      requestId: randomUUID(),
    })) as AppLanguage;
  }

  /** 将宿主异常压缩为可克隆诊断载荷，再交给 worker 内的 LogManager。 */
  public async recordHostDiagnostic(args: {
    level: BackendRuntimeDiagnosticLevel;
    messageKey: LocaleKey;
    error?: unknown;
    context?: LogErrorContextInput;
  }): Promise<void> {
    await this.request({
      type: "record_host_diagnostic",
      requestId: randomUUID(),
      level: args.level,
      messageKey: args.messageKey,
      ...(args.error === undefined ? {} : { error: to_log_error(args.error) }),
      ...(args.context === undefined ? {} : { context: sanitize_log_error_context(args.context) }),
    });
  }

  /** 注册 requestId 后再发消息，确保同步到达的响应也能找到结算目标。 */
  private async request(message: BackendRuntimeMainMessage): Promise<unknown> {
    const worker = this.worker;
    if (worker === null) throw new Error("Backend runtime worker has not started.");
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(message.requestId, { resolve, reject });
    });
    worker.postMessage(message);
    return await result;
  }

  /** 分流宿主回调和普通控制响应；生命周期消息只由 start 监听器消费。 */
  private handle_message(message: BackendRuntimeWorkerMessage): void {
    if (message.type === "host_cancel") {
      this.host_controllers.get(message.requestId)?.abort();
      return;
    }
    if (message.type === "host_request") {
      void this.handle_host_request(message.requestId, message.operation);
      return;
    }
    if (message.type !== "response") return;
    const pending = this.pending.get(message.requestId);
    if (pending === undefined) return;
    this.pending.delete(message.requestId);
    if (message.result.ok) pending.resolve(message.result.data);
    else pending.reject(to_error(message.result.error));
  }

  /** 在 Electron main 执行 worker 无权访问的宿主操作，并把错误结构化回传。 */
  private async handle_host_request(
    request_id: string,
    operation: BackendRuntimeHostOperation,
  ): Promise<void> {
    let result: BackendRuntimeResult;
    const controller = new AbortController();
    this.host_controllers.set(request_id, controller);
    try {
      let data: unknown;
      switch (operation.kind) {
        case "render_image_text_page":
          if (!this.options.imageTextHost) throw new Error("Image text host missing");
          data = await this.options.imageTextHost(operation, controller.signal);
          break;
        case "prepare_image":
          data = await this.options.imageHost(operation, controller.signal);
          break;
        case "print_pdf":
          if (!this.options.pdfHost) throw new Error("PDF host missing.");
          data = await this.options.pdfHost(operation, controller.signal);
          break;
        case "resolve_proxy":
          data = await this.options.resolveProxy(operation.url);
          break;
        case "open_directory":
          data = await this.options.openDirectory(operation.path);
          break;
        case "pick_save_path":
          data = await this.options.pickSavePath(operation.defaultName);
          break;
      }
      result = { ok: true, data };
    } catch (error) {
      result = { ok: false, error: to_log_error(error) };
    }
    this.host_controllers.delete(request_id);
    this.worker?.postMessage({ type: "host_response", requestId: request_id, result });
  }

  /** 统一结算启动与控制请求；只有 ready 后的非主动退出才升级为应用级故障。 */
  private handle_exit(error: Error): void {
    // error 可能早于 exit 到达，必须先关闭请求入口，避免两事件之间产生永不结算的新请求。
    this.worker = null;
    for (const controller of this.host_controllers.values()) controller.abort();
    this.host_controllers.clear();
    if (this.exit_handled) return;
    this.exit_handled = true;
    this.start_reject?.(error);
    this.start_reject = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (!this.stopped && this.ready) this.options.onUnexpectedExit(error);
  }
}

/** 把 worker 返回的结构化错误恢复为保留名称和调用栈的本地 Error。 */
function to_error(value: unknown): Error {
  const error = normalize_log_error(value, "Backend runtime 调用失败。");
  const result = new Error(error.message);
  result.name = error.name ?? "BackendRuntimeError";
  if (error.stack === undefined) delete result.stack;
  else result.stack = error.stack;
  return result;
}
