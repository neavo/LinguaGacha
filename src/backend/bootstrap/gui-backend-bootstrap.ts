import path from "node:path";
import { is_temporary_project_file_name } from "../app/app-path-service";
import type { AppLanguage } from "../../domain/app-language";
import { AgentSystemSkillService } from "../agent/agent-system-skill-service";
import type { PDFHost } from "../../shared/pdf";
import type { ImageTextHost } from "../../shared/image-text";
import type { AgentImageHost } from "../../shared/agent-image";
import type { AgentService } from "../agent/agent-service";
import { default_native_fs } from "../../native/native-fs";
import { ApiGatewayServer } from "../api/api-gateway-server";
import { ApiStreamHub } from "../api/api-stream-hub";
import { t_main_log } from "../log/log-text";
import type { ProxyResolver } from "../../native/proxy-route";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import { AppError } from "../../shared/error";
import type { LogTargets } from "../../shared/log";
import { write_bootstrap_error } from "./bootstrap-log";
import { AgentRuntimeHost } from "./agent-runtime-host";
import { BackendResources, collect_failure } from "./backend-resources";
import type { BackendServices } from "./backend-services";
import type { AppResources } from "../../native/app-resources";

type GuiBackendBootstrapState = "idle" | "starting" | "ready" | "stopping" | "stopped" | "failed";

export interface GuiBackendBootstrapOptions {
  defaultAppLanguage: AppLanguage; // 宿主解析的首次设置默认语言。
  pdfHost?: PDFHost;
  imageTextHost?: ImageTextHost;
  imageHost: AgentImageHost;
  appRoot: string; // 安装根与便携数据位置
  resources: AppResources; // 当前版本完整只读资源快照
  logTargets?: Partial<LogTargets>; // GUI Backend 日志出口
  proxyResolver: ProxyResolver; // Electron main 提供的代理解析端口
  openDirectory: (path: string) => Promise<void>; // Electron main 副作用端口
  pickSavePath: (defaultName: string) => Promise<string | null>; // 原生保存选择，取消返回 null
  workerExecution: BackendWorkerExecution; // 正式 worker_threads 与测试执行策略
}

export interface GuiBackendBootstrapStartResult {
  apiBaseUrl: string;
  backendServices: BackendServices<AgentService>;
  readAppLanguage: () => unknown;
}

/** GUI Backend 的完整组合根。Agent、SSE 与 Gateway 在该入口恒定存在。 */
export class GuiBackendBootstrap {
  private state: GuiBackendBootstrapState = "idle";
  private resources: BackendResources | null = null;
  private event_stream: ApiStreamHub | null = null;
  private agent_runtime: AgentRuntimeHost | null = null;
  private gateway: ApiGatewayServer | null = null;
  private start_promise: Promise<GuiBackendBootstrapStartResult> | null = null; // stop 等待在途启动后再释放资源
  private stop_promise: Promise<void> | null = null; // 并发 stop 共用一次清理，清理期间拒绝 start

  /** 保存入口注入的宿主端口，资源只在 start 中创建。 */
  public constructor(private readonly options: GuiBackendBootstrapOptions) {}

  /** idle、stopped 与已清理的 failed 都没有活动 GUI Backend 资源。 */
  public isStopped(): boolean {
    return this.state === "idle" || this.state === "stopped" || this.state === "failed";
  }

  /** 串行启动完整 GUI Backend，并处理启动期间到达的 stop。 */
  public async start(): Promise<GuiBackendBootstrapStartResult> {
    const stop_in_progress = this.stop_promise !== null;
    if ((this.state !== "idle" && this.state !== "stopped") || stop_in_progress) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "gui_backend_bootstrap_start_invalid_state",
          state: this.state,
          stop_in_progress,
        },
      });
    }
    const starting = this.start_runtime();
    this.start_promise = starting;
    try {
      const result = await starting;
      const stopping = this.stop_promise;
      if (stopping !== null) {
        await stopping;
        throw new AppError("runtime.disposed", {
          diagnostic_context: { reason: "gui_backend_bootstrap_stopped_during_start" },
        });
      }
      return result;
    } finally {
      if (this.start_promise === starting) this.start_promise = null;
    }
  }

  /** 按共享资源、业务服务、Agent 运行时、Gateway 的顺序完成装配。 */
  private async start_runtime(): Promise<GuiBackendBootstrapStartResult> {
    this.state = "starting";
    try {
      const resources = await BackendResources.start({
        defaultAppLanguage: this.options.defaultAppLanguage,
        appRoot: this.options.appRoot,
        builtinRoot: this.options.resources.builtinRoot,
        ...(this.options.logTargets === undefined ? {} : { logTargets: this.options.logTargets }),
        proxyResolver: this.options.proxyResolver,
      });
      this.resources = resources;
      await clear_stale_temporary_projects(resources);
      const event_stream = new ApiStreamHub();
      this.event_stream = event_stream;
      const publish = event_stream.publish.bind(event_stream);
      const agent_runtime = await AgentRuntimeHost.start({
        resources,
        workerExecution: this.options.workerExecution,
        appResources: this.options.resources,
        imageHost: this.options.imageHost,
        imageTextHost: this.options.imageTextHost,
        pdfHost: this.options.pdfHost,
        openDirectory: this.options.openDirectory,
        pickSavePath: this.options.pickSavePath,
        publishEvent: publish,
        publishAgent: publish,
      });
      this.agent_runtime = agent_runtime;
      const { services } = agent_runtime;
      resources.settings.set_stream_publisher(event_stream);
      const gateway = new ApiGatewayServer({
        backendServices: services,
        skillsService: agent_runtime.skills,
        systemSkillsService: new AgentSystemSkillService(
          resources.paths,
          resources.settings,
          services.globalGate,
        ),
        eventStream: event_stream,
      });
      this.gateway = gateway;
      const gateway_result = await gateway.start();
      this.state = "ready";
      services.start_model_catalog_check();
      return {
        apiBaseUrl: gateway_result.baseUrl,
        backendServices: services,
        readAppLanguage: () => resources.settings.read_app_language(),
      };
    } catch (error) {
      this.state = "failed";
      const failures: unknown[] = [error];
      const log_manager = this.resources?.logManager;
      if (log_manager !== undefined) {
        try {
          write_bootstrap_error(
            t_main_log("app.diagnostic.lifecycle.backend_gateway_start_failed"),
            { error },
            log_manager,
          );
        } catch (log_error) {
          failures.push(log_error);
        }
      }
      await this.dispose_runtime(failures);
      if (failures.length > 1) {
        throw new AggregateError(failures, "GUI Backend startup and cleanup failed.");
      }
      throw error;
    }
  }

  /** 幂等等待在途启动并逆序释放当前已创建的资源。 */
  public async stop(): Promise<void> {
    if (this.stop_promise !== null) {
      await this.stop_promise;
      return;
    }
    const starting = this.start_promise;
    const stopping = (async () => {
      if (starting !== null) await starting.catch(() => undefined);
      const failures: unknown[] = [];
      await this.dispose_runtime(failures);
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to close GUI Backend resources.");
      }
    })();
    this.stop_promise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stop_promise === stopping) this.stop_promise = null;
    }
  }

  /** 单项清理失败不跳过后续资源，最终由调用方统一汇总。 */
  private async dispose_runtime(failures: unknown[]): Promise<void> {
    if (this.state === "stopped" && this.resources === null) return;
    this.state = "stopping";
    const gateway = this.gateway;
    this.gateway = null;
    const drained = collect_failure(failures, async () => await gateway?.stop());
    const agent_runtime = this.agent_runtime;
    this.agent_runtime = null;
    await agent_runtime?.dispose(failures, drained);
    await drained;
    this.resources?.settings.set_stream_publisher(null);

    this.event_stream?.stop();
    this.event_stream = null;

    const resources = this.resources;
    this.resources = null;
    await collect_failure(failures, async () => await resources?.dispose());
    this.state = "stopped";
  }
}

/** 正式工程可与草稿共存，只回收直接子项中的保留文件名。 */
async function clear_stale_temporary_projects(resources: BackendResources): Promise<void> {
  const directory = resources.paths.get_projects_dir();
  if (!default_native_fs.exists(directory)) return;
  const warn = (error: unknown, location: string) =>
    resources.logManager.warning("未命名工程清理失败。", {
      source: "temporary_project_cleanup",
      context: { path: location },
      error,
    });
  try {
    for (const entry of default_native_fs.read_dirents(directory)) {
      if (!entry.isFile() || !is_temporary_project_file_name(entry.name)) continue;
      const file = path.join(directory, entry.name);
      try {
        await default_native_fs.remove_async(file, { force: true });
      } catch (error) {
        warn(error, file);
      }
    }
  } catch (error) {
    warn(error, directory);
  }
}
