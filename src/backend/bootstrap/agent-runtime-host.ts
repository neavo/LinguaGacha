import path from "node:path";
import type { TranslationOutputPaths } from "../../shared/translation-generation";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import type { AppResources } from "../../native/app-resources";
import { default_native_fs } from "../../native/native-fs";
import type { AgentImageHost } from "../../shared/agent-image";
import type { ImageTextHost } from "../../shared/image-text";
import type { PDFHost } from "../../shared/pdf";
import { AgentImageService } from "../agent/agent-image-service";
import { AgentService, load_agent_resources } from "../agent/agent-service";
import { AgentSkillsService } from "../agent/agent-skills-service";
import { AgentExecutionRuntime } from "../agent/execution/runtime";
import { AgentPackageSources } from "../agent/package-source";
import { AgentWorkspaceDirectories } from "../agent/workspace/directories";
import { AgentWorkspaceRunner } from "../agent/workspace/runtime/runner";
import { AgentWorkspaceService } from "../agent/workspace/service";
import { t_main_log } from "../log/log-text";
import { collect_failure, type BackendResources } from "./backend-resources";
import { BackendServices, type BackendServicesOptions } from "./backend-services";

export interface AgentRuntimeHostOptions {
  resources: BackendResources;
  workerExecution: BackendWorkerExecution;
  appResources: AppResources;
  imageHost: AgentImageHost;
  imageTextHost?: ImageTextHost | undefined;
  pdfHost?: PDFHost | undefined;
  openDirectory: (path: string) => Promise<void>;
  pickSavePath: (defaultName: string) => Promise<string | null>;
  publishEvent: BackendServicesOptions["publishEvent"];
  publishAgent: Parameters<typeof AgentService.open>[0]["publish"];
  unattended?: { workspaceRootDir: string; onOutputPaths: (paths: TranslationOutputPaths) => void };
}

/** GUI 与 CLI 共用的 Agent 运行时装配与逆序释放单元。 */
export class AgentRuntimeHost {
  /** 共享资源由宿主持有，工程服务先于工作区和执行环境关闭。 */
  private constructor(
    public readonly services: BackendServices<AgentService>,
    public readonly skills: AgentSkillsService,
    private readonly directories: AgentWorkspaceDirectories,
    private readonly images: AgentImageService,
    private readonly execution: AgentExecutionRuntime,
    private readonly package_sources: AgentPackageSources,
  ) {}

  /** 装配工作区、共享执行环境、技能与工程 Agent 工厂；初始化失败自动逆序清理。 */
  public static async start(options: AgentRuntimeHostOptions): Promise<AgentRuntimeHost> {
    const { resources, appResources, unattended } = options;
    const images = new AgentImageService(options.imageHost); // 先于 BackendServices 创建，供对话与 OneShot/批量请求共用宿主的 JPEG 发送转码能力
    const services = new BackendServices<AgentService>({
      proxyResolver: resources.proxyResolver,
      paths: resources.paths,
      metadata: resources.metadata,
      appSettingService: resources.settings,
      database: resources.database,
      logManager: resources.logManager,
      publishEvent: options.publishEvent,
      openOutputFolder: options.openDirectory,
      backendParsersDirectory: appResources.backendParsersDirectory,
      fontsDirectory: appResources.fontsDirectory,
      workerExecution: options.workerExecution,
      convertImageToJpeg: async (image, signal) => (await images.prepare_jpeg(image, signal)).data,
    });
    const directories = new AgentWorkspaceDirectories(
      unattended?.workspaceRootDir ?? resources.paths.get_agent_workspace_root_dir(),
      default_native_fs,
      (error) =>
        resources.logManager.warning("Agent 工作区目录操作失败。", {
          source: "agent_workspace",
          error,
        }),
    );
    // CLI 隔离会话目录，仍与 GUI 共用应用管理的 Node 和 Python 环境。
    const execution = new AgentExecutionRuntime({
      paths: resources.paths,
      binDirectory: appResources.binDirectory,
      fontsDirectory: appResources.fontsDirectory,
      agentRuntimeDirectory: appResources.agentRuntimeDirectory,
      agentNpmCliDirectory: appResources.agentNpmCliDirectory,
      proxyResolver: resources.proxyResolver,
    });
    const skills = new AgentSkillsService(
      resources.paths,
      resources.settings,
      resources.logManager,
      services.globalGate,
    );
    const runner = new AgentWorkspaceRunner({
      execution,
      paths: resources.paths,
      getSkillDirectories: () =>
        Object.fromEntries(
          skills.get_current().map((skill) => [skill.name, path.dirname(skill.filePath)]),
        ),
    });
    const package_sources = new AgentPackageSources({
      t: t_main_log,
      log: (message) => resources.logManager.info(message, { source: "agent_package_source" }),
    });
    const host = new AgentRuntimeHost(
      services,
      skills,
      directories,
      images,
      execution,
      package_sources,
    );
    try {
      const protected_chat_ids = new Set<string>();
      const agent_resources = load_agent_resources(resources.paths);
      await skills.refresh();
      services.openAgent = (project) =>
        AgentService.open({
          projectId: project.id,
          projectPath: project.path,
          database: resources.database,
          auth: services.modelAuth,
          acp: services.acp,
          skills,
          catalog: services.modelCatalog,
          providers: services.modelProviders,
          images,
          batchTranslation: project.batchTranslation,
          batchRequests: project.batchRequests,
          resources: agent_resources,
          settings: resources.settings,
          userAgent: resources.metadata.build_linguagacha_user_agent(),
          runtimeGate: project.gate,
          directories,
          protectedChatIds: protected_chat_ids,
          workspace: new AgentWorkspaceService({
            images,
            directories,
            projectPath: project.path,
            cache: project.cache,
            proofreading: project.proofreading.query,
            database: resources.database,
            knowledge: project.knowledge,
            runtimeGate: project.gate,
            writeStore: project.writes,
            files: project.content,
            generation: {
              generate_staging_files: project.generation.generate_staging_files.bind(
                project.generation,
              ),
              read_output_paths: (directory) => {
                const paths = project.generation.read_output_paths(directory);
                unattended?.onOutputPaths(paths); // 只核对本次脚本实际取得的交付目录。
                return paths;
              },
            },
            logManager: project.log,
            run: runner.run.bind(runner),
            packageSources: package_sources,
            imageTextHost: options.imageTextHost,
            pdfHost: options.pdfHost,
            openDirectory: options.openDirectory,
            pickSavePath: options.pickSavePath,
          }),
          logManager: project.log,
          publish: options.publishAgent,
          unattended: unattended !== undefined,
        });
      return host;
    } catch (error) {
      const failures: unknown[] = [error];
      await host.dispose(failures);
      if (failures.length > 1) {
        throw new AggregateError(failures, "Agent runtime startup and cleanup failed.");
      }
      throw error;
    }
  }

  /** 取消上传与图片准备，随后等待工程、工作区清理、执行环境和包源探测依次退出。 */
  public async dispose(failures: unknown[], requests_drained?: Promise<void>): Promise<void> {
    for (const project of this.services.projects.values())
      await collect_failure(failures, () => project.agent?.cancel_uploads());
    await collect_failure(failures, () => this.images.clear());
    await collect_failure(failures, () => this.services.dispose(requests_drained));
    await collect_failure(failures, () => this.directories.drain_prune());
    await collect_failure(failures, () => this.execution.close());
    await collect_failure(failures, () => this.package_sources.close());
  }
}
