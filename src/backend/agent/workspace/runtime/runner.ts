import {
  execute_generate_files_request,
  execute_get_output_paths_request,
  type WorkspaceGetOutputPathsPort,
  type WorkspaceGenerateFilesPort,
} from "../../tools/generate-files";
import {
  execute_render_image_text_request,
  type WorkspaceRenderImageTextPort,
} from "../../tools/render-image-text";
import type { ImageTextFontInfo } from "../../../../shared/image-text";
import { execute_search_request } from "../../search/request";
import type { SearchPort } from "../../search/schema";
import { execute_image_request } from "../../tools/emit-image";
import { execute_doing_request } from "../../tools/doing";
import {
  execute_read_system_skill_request,
  execute_write_system_skill_request,
  type WorkspaceSystemSkillsPort,
} from "../../tools/system-skills";
import { execute_print_pdf_request, type WorkspacePrintPDFPort } from "../../tools/print-pdf";
import {
  execute_inspect_sources_request,
  type WorkspaceInspectSourcesPort,
} from "../../tools/inspect-sources";
import { fork, type ForkOptions } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  AgentExecutionError,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AgentExecutionRuntime,
} from "../../execution/runtime";
import type { Supervisor } from "../../../../native/supervisor";
import { read_agent_process_output } from "../../process-output";
import { default_native_fs } from "../../../../native/native-fs";
import type { AppPathService } from "../../../app/app-path-service";
import {
  AGENT_WORKSPACE_ENTRY_ENV,
  type WorkspaceError,
  type WorkspaceOperation,
  type WorkspaceRequest,
  type WorkspaceResponse,
  type AgentWorkspaceRuntimeChildMessage,
  type AgentWorkspaceRuntimeParentMessage,
} from "./protocol";
import { AGENT_WORKSPACE_WORK_ROOT } from "./policy";
import { is_app_error } from "../../../../shared/error";

export type AgentWorkspaceRunRequest = AgentExecutionRequest &
  Readonly<{
    scriptPath: string; // 同一执行的脚本与两路日志路径由 WorkspaceService 唯一确定
    workDirectory?: string; // 仅子代理传入专属目录的绝对路径，运行时据此收窄 `ws` 能力。
    search?: SearchPort; // 本次执行的凭据留在宿主闭包中。
    renderImageText?: WorkspaceRenderImageTextPort; // 漫画批量绘字宿主端口。
    listImageTextFonts?: (signal: AbortSignal) => Promise<ImageTextFontInfo[]>; // 枚举本机已安装字体族端口。
    generateFiles?: WorkspaceGenerateFilesPort;
    getOutputPaths?: WorkspaceGetOutputPathsPort;
    printPDF?: WorkspacePrintPDFPort;
    inspectSources?: WorkspaceInspectSourcesPort; // 父进程内绑定本次工作区执行，不经过 IPC 序列化
    emitImage?: (path: string, signal: AbortSignal) => Promise<void>;
    doing?: (text: string | null) => Promise<void>; // 本次执行借用会话写入口，不持有状态副本
    systemSkills?: WorkspaceSystemSkillsPort; // 仅主代理注入应用级系统设定读写端口，子代理禁用
  }>;

type WorkspaceProcessResult = {
  exitCode: number | null;
  signal: string | null;
  failure?: string; // 可修复的执行失败，读取输出文件后再形成完整错误记录
};

export type AgentWorkspaceExecution = AgentExecutionResult & Readonly<{ scriptPath: string }>;

/** 程序失败保留可修复的执行记录。宿主故障继续使用应用诊断通道。 */
export class AgentWorkspaceRunError extends Error {
  /** 执行失败携带同一份输出记录，服务层直接投影给模型。 */
  public constructor(
    message: string,
    public readonly execution: AgentWorkspaceExecution,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** 父进程拥有执行、取消与回收。Node 自身拥有程序及其异步任务的完成语义。 */
export class AgentWorkspaceRunner {
  private readonly execution: AgentExecutionRuntime;
  private readonly paths: Pick<
    AppPathService,
    "get_agent_user_skill_dir" | "get_agent_builtin_skill_dir"
  >;
  private readonly get_skill_directories: () => Readonly<Record<string, string>>; // 每次启动读取最新生效技能目录映射，供 `@lg-skill/*` 与 `ws.skillPath` 使用。
  private cached_runtime_directory: string | undefined; // 应用随附运行目录固定不变，首次解析后缓存。
  private cached_builtin_roots: readonly string[] | undefined; // 内置技能目录固定不变，首次解析后缓存。

  /** 保存当前应用版本的共享执行环境与技能目录入口。 */
  public constructor(options: {
    execution: AgentExecutionRuntime;
    paths: Pick<AppPathService, "get_agent_user_skill_dir" | "get_agent_builtin_skill_dir">;
    getSkillDirectories?: () => Readonly<Record<string, string>>;
  }) {
    this.execution = options.execution;
    this.paths = options.paths;
    this.get_skill_directories = options.getSkillDirectories ?? (() => ({}));
  }

  /** 等待 close 后才返回，调用方据此释放工作区互斥。 */
  public async run(
    request: AgentWorkspaceRunRequest,
    signal: AbortSignal,
  ): Promise<AgentWorkspaceExecution> {
    try {
      return await this.execution.with_environment(
        request,
        signal,
        (owner, env, execution_signal) => this.run_prepared(request, execution_signal, owner, env),
      );
    } catch (error) {
      if (error instanceof AgentExecutionError)
        throw new AgentWorkspaceRunError(
          error.message,
          { scriptPath: request.scriptPath, ...error.execution },
          { cause: error },
        );
      throw error;
    }
  }

  /** 固定本次启动的资源路径与入口标记，再交给受监管的子进程执行。 */
  private async run_prepared(
    request: AgentWorkspaceRunRequest,
    signal: AbortSignal,
    owner: Supervisor,
    env: NodeJS.ProcessEnv,
  ): Promise<AgentWorkspaceExecution> {
    signal.throwIfAborted();
    // 宿主先解析祖先链接，cwd、预加载与模块根使用同一真实位置。
    const workspace_path = default_native_fs.real_path(request.workspacePath);
    const agent_runtime_directory = (this.cached_runtime_directory ??= default_native_fs.real_path(
      this.execution.agentRuntimeDirectory,
    ));
    const bootstrap_path = path.join(agent_runtime_directory, "bootstrap.mjs");
    const user_skill_directory = this.paths.get_agent_user_skill_dir();
    default_native_fs.make_dir(user_skill_directory); // `ws.userSkillDirectory` 承诺目录存在
    this.cached_builtin_roots ??= resolve_optional_real_paths(
      this.paths.get_agent_builtin_skill_dir(),
    );
    // 工作区与用户技能模块可能经逻辑入口或外部链接加载，每次 run 仅重解析可变目录。
    const module_roots = [
      request.workspacePath,
      workspace_path,
      ...resolve_optional_real_paths(path.join(workspace_path, AGENT_WORKSPACE_WORK_ROOT)),
      ...resolve_optional_real_paths(user_skill_directory),
      ...this.cached_builtin_roots,
    ];
    // 脚本与日志共用已创建的目录，直接以写模式打开。
    // 标准异步资源释放在返回或抛错前关闭句柄，第二路打开失败也会释放第一路。
    await using stdout = await default_native_fs.open_file(
      path.join(workspace_path, request.stdoutPath),
      "w",
    );
    await using stderr = await default_native_fs.open_file(
      path.join(workspace_path, request.stderrPath),
      "w",
    );
    const launch_options: ForkOptions & { windowsHide: boolean } = {
      execPath: this.execution.nodeExecutable,
      execArgv: [
        // 保留工作材料与技能的逻辑入口，模块解析钩子同时匹配逻辑位置和真实位置。
        "--preserve-symlinks",
        "--preserve-symlinks-main",
        "--disable-warning=ExperimentalWarning",
        "--import",
        pathToFileURL(bootstrap_path).href,
      ],
      cwd: workspace_path,
      // 启动参数由 runner 拥有，禁止继承父进程的 Node 注入选项。入口标记只交给根进程。
      env: { ...env, [AGENT_WORKSPACE_ENTRY_ENV]: "1" },
      // Windows 跳过 libuv 的隐式 Job，由本次监管程序登记目标。
      detached: true,
      windowsHide: true,
      stdio: ["ignore", stdout.fd, stderr.fd, "ipc"],
    };

    const process_result = await this.run_process(
      path.resolve(workspace_path, request.scriptPath),
      agent_runtime_directory,
      user_skill_directory,
      [...new Set(module_roots.map((entry) => pathToFileURL(entry + path.sep).href))],
      launch_options,
      signal,
      request,
      owner,
    );
    const execution: AgentWorkspaceExecution = {
      scriptPath: request.scriptPath,
      exitCode: process_result.exitCode,
      signal: process_result.signal,
      stdout: read_agent_process_output(workspace_path, request.stdoutPath, "stdout"),
      stderr: read_agent_process_output(workspace_path, request.stderrPath, "stderr"),
    };
    if (process_result.failure !== undefined)
      throw new AgentWorkspaceRunError(process_result.failure, execution);
    return execution;
  }

  /** 子进程直接写入日志文件。父进程只处理 IPC 和生命周期，close 后再读取结果。 */
  private run_process(
    script_path: string,
    agent_runtime_directory: string,
    user_skill_directory: string,
    module_roots: readonly string[],
    launch_options: ForkOptions,
    signal: AbortSignal,
    run_request: AgentWorkspaceRunRequest,
    owner: Supervisor,
  ): Promise<WorkspaceProcessResult> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = fork(script_path, [], launch_options);
      const requests = new Map<number, AbortController>();
      const leases = new Map<number, () => void>();
      const operations = new Set<Promise<void>>(); // 回收前等待宿主资源实际结算
      let closed = false;
      let disconnected = false; // 子进程断开 IPC 或回包断管后停止继续投递响应
      let terminal_error: unknown; // 首个终止原因拥有结果，close 只负责回收与结算

      /** 终止当前进程时取消宿主等待，迟到响应不再投递。 */
      const abort_requests = (reason: unknown): void => {
        for (const controller of requests.values()) controller.abort(reason);
        requests.clear();
      };
      /** 所有强制终止路径共用一次回收。输出等 close 后收齐。 */
      const terminate = (reason: unknown): void => {
        if (terminal_error !== undefined) return;
        terminal_error = reason;
        abort_requests(reason);
        // attach 请求先于停止入队，由监管器结束目标，避免根进程先消失导致登记失败。
        owner.stop();
      };
      /** IPC 发送失败沿同一终止路径处理；子进程提前退出后的迟到回包断管不覆盖真实退出结果。 */
      const send = (message: AgentWorkspaceRuntimeParentMessage): void => {
        if (closed || disconnected || !child.connected || terminal_error !== undefined) return;
        child.send(message, (error) => {
          if (error === null) return;
          const code = (error as NodeJS.ErrnoException).code;
          if (
            message.type === "response" &&
            typeof code === "string" &&
            IPC_CLOSED_CODES.has(code)
          ) {
            disconnected = true;
            abort_requests(error);
            return;
          }
          terminate(error);
        });
      };
      /** 按操作种类受编译期约束穷尽分发，新增协议操作时自动检出遗漏。 */
      const request_handlers: {
        [K in WorkspaceOperation]: (
          id: number,
          request: WorkspaceRequest<K>,
          request_signal: AbortSignal,
        ) => Promise<WorkspaceResponse<K>> | WorkspaceResponse<K>;
      } = {
        acquire_resource: async (id, request, request_signal) => {
          const { resource } = request;
          if (
            resource !== "npm" &&
            resource !== "uv" &&
            resource !== "gpu" &&
            resource !== "models"
          )
            throw new Error("Invalid workspace resource.");
          const release = await this.execution.acquire_resource(owner, resource, request_signal);
          if (request_signal.aborted) {
            release();
            throw request_signal.reason;
          }
          leases.set(id, release);
          return id;
        },
        release_resource: (_id, request) => {
          leases.get(request.lease)?.();
          leases.delete(request.lease);
          return null;
        },
        search: (_id, request, request_signal) =>
          execute_search_request(request, request_signal, run_request.search),
        doing: (_id, request, request_signal) =>
          execute_doing_request(request, request_signal, run_request.doing),
        read_system_skill: (_id, request, request_signal) =>
          execute_read_system_skill_request(request, request_signal, run_request.systemSkills),
        write_system_skill: (_id, request, request_signal) =>
          execute_write_system_skill_request(request, request_signal, run_request.systemSkills),
        emit_image: (_id, request, request_signal) =>
          execute_image_request(request, request_signal, run_request.emitImage),
        get_output_paths: (_id, request, request_signal) =>
          execute_get_output_paths_request(request, request_signal, run_request.getOutputPaths),
        generate_files: (_id, request, request_signal) =>
          execute_generate_files_request(request, request_signal, run_request.generateFiles),
        render_image_text: (_id, request, request_signal) =>
          execute_render_image_text_request(request, request_signal, run_request.renderImageText),
        list_image_text_fonts: (_id, _request, request_signal) => {
          if (!run_request.listImageTextFonts) throw new Error("Image text renderer unavailable.");
          return run_request.listImageTextFonts(request_signal);
        },
        print_pdf: (_id, request, request_signal) =>
          execute_print_pdf_request(request, request_signal, run_request.printPDF),
        inspect_sources: (_id, request, request_signal) =>
          execute_inspect_sources_request(request, request_signal, run_request.inspectSources),
      };
      /** 参数在父进程信任边界收窄后才交给宿主能力。 */
      const handle_request = <K extends WorkspaceOperation>(
        id: number,
        request: WorkspaceRequest<K> & { kind: K },
      ): void => {
        if (requests.has(id)) throw new Error("Workspace runtime reused a request id.");
        const controller = new AbortController();
        requests.set(id, controller);
        const execute = async (): Promise<WorkspaceResponse> => {
          if (!Object.hasOwn(request_handlers, request.kind))
            throw new Error("Invalid workspace request.");
          const kind: K = request.kind;
          return await request_handlers[kind](id, request, controller.signal);
        };
        const operation = execute()
          .then(
            (value) => {
              if (requests.get(id) !== controller || controller.signal.aborted) return;
              send({ type: "response", id, result: { ok: true, value } });
            },
            (error: unknown) => {
              if (requests.get(id) !== controller || controller.signal.aborted) return;
              send({
                type: "response",
                id,
                result: { ok: false, error: format_ipc_error(error) },
              });
            },
          )
          .finally(() => {
            requests.delete(id);
            operations.delete(operation);
          });
        operations.add(operation);
      };
      const abort_listener = (): void => terminate(signal.reason);
      signal.addEventListener("abort", abort_listener, { once: true });
      child.on("message", (message: AgentWorkspaceRuntimeChildMessage) => {
        if (terminal_error !== undefined) return;
        try {
          switch (message.type) {
            case "request":
              handle_request(message.id, message.request);
              break;
            case "cancel":
              requests.get(message.id)?.abort(new Error("Workspace request was cancelled."));
              break;
            default:
              throw new Error("Workspace runtime sent an invalid message.");
          }
        } catch (error) {
          terminate(error);
        }
      });
      child.once("disconnect", () => {
        disconnected = true;
      });
      child.once("error", terminate);
      child.once("close", (exitCode, exitSignal) => {
        closed = true;
        signal.removeEventListener("abort", abort_listener);
        abort_requests(new Error("Workspace process closed."));
        void Promise.allSettled([supervision, ...operations]).then(([supervisor_result]) => {
          if (supervisor_result?.status === "rejected") {
            reject(supervisor_result.reason);
            return;
          }
          if (terminal_error !== undefined) reject(terminal_error);
          else
            resolve({
              exitCode,
              signal: exitSignal ?? null,
              ...(exitCode !== 0 ? { failure: "Workspace program exited unsuccessfully." } : {}),
            });
        });
      });
      const supervision = (async () => {
        try {
          if (child.pid === undefined) throw new Error("Workspace process did not start.");
          await owner.attach(child.pid);
          send({
            type: "start",
            userSkillDirectory: user_skill_directory,
            fontsDirectory: this.execution.fontsDirectory,
            nodeRoot: this.execution.nodeRoot,
            agentRuntimeDirectory: agent_runtime_directory,
            agentNpmCliDirectory: this.execution.agentNpmCliDirectory,
            moduleRoots: module_roots,
            skillDirectories: this.get_skill_directories(),
            uv: this.execution.uv,
            modelsDirectory: this.execution.modelsDirectory,
            ...(run_request.workDirectory === undefined
              ? {}
              : { workDirectory: run_request.workDirectory }),
          });
          await owner.settle(signal);
        } catch (error) {
          terminate(error);
          // 监管失败时由宿主回收根进程。正常停止与超时由监管器回收进程树。
          if (!signal.aborted || error !== signal.reason) child.kill("SIGKILL");
          throw error;
        }
      })();
      // close 的结算路径消费监管失败，提前注册避免在进程退出前成为未处理拒绝。
      void supervision.catch(() => {});
      if (signal.aborted) abort_listener();
    });
  }
}

// 子进程退出关闭 IPC 管道后，父进程异步回包可能收到的断管错误码。
const IPC_CLOSED_CODES = new Set(["EPIPE", "ERR_IPC_CHANNEL_CLOSED"]);

// 仅将明确的文件系统 IO 错误码映射为公开文件错误，避免把网络或进程异常误判为文件 IO 失败。
const FILE_IO_ERRNO_CODES = new Set([
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "ENOSPC",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENAMETOOLONG",
  "EROFS",
  "EIO",
  "ELOOP",
]);

/** 将宿主请求异常归一为 IPC 公开错误结构：保留 `AppError`，并将文件系统 errno 归为公开文件错误。 */
function format_ipc_error(error: unknown): WorkspaceError {
  if (is_app_error(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(Object.keys(error.public_details).length === 0
        ? {}
        : { public_details: error.public_details }),
    };
  }
  const system = error instanceof Error ? (error as NodeJS.ErrnoException) : null;
  if (typeof system?.code === "string" && typeof system.syscall === "string") {
    if (system.code === "ENOENT") return { code: "file.not_found", message: system.message };
    if (FILE_IO_ERRNO_CODES.has(system.code))
      return { code: "file.io_failed", message: system.message };
  }
  return {
    code: "runtime.internal_invariant",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** 同时返回逻辑入口与真实路径；缺失的可选目录仅保留逻辑入口。 */
function resolve_optional_real_paths(entry: string): string[] {
  try {
    return [entry, default_native_fs.real_path(entry)];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [entry];
    throw error;
  }
}
