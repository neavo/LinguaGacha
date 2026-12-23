import path from "node:path";

import type { BatchTranslationTargetSnapshot } from "../../../domain/batch-translation";
import { type JsonRecord } from "../../../domain/json";
import { default_native_fs, type NativeFs } from "../../../native/native-fs";
import type { AgentFileAttachment, AgentWorkspaceLinkResult } from "../../../shared/agent";
import { AGENT_IMAGE_INPUT_MAX_BYTES, type AgentImage } from "../../../shared/agent-image";
import type { AgentFileCandidate } from "../../../shared/agent-reference";
import type { AgentFile } from "../../../shared/agent-workspace-file";
import * as AppErrors from "../../../shared/error";
import type { ImageTextHost } from "../../../shared/image-text";
import type { PDFHost } from "../../../shared/pdf";
import type { ProjectDataSectionRevisions } from "../../../shared/project-event";
import type { KnowledgeFile } from "../../../shared/project-knowledge";
import { random_id } from "../../../shared/utils/identifier";
import type { CacheReadPort } from "../../cache/cache-types";
import type { ProjectDatabase } from "../../database/database-operations";
import type { TranslationFileGenerationService } from "../../file/translation-file-generation-service";
import type { LogWriter } from "../../log/log-manager";
import {
  workspace_quality_kinds,
  resolve_agent_workspace_knowledge,
  type AgentWorkspaceAppliedSummary,
  type AgentWorkspaceRejectedChange,
} from "../../project/agent-workspace-write";
import type { ProjectContentService } from "../../project/project-content-service";
import type { ProjectKnowledgeService } from "../../project/project-knowledge-service";
import type { ProjectWriteStore } from "../../project/project-write-store";
import type { ProofreadingQueryService } from "../../proofreading/proofreading-query-service";
import type { ProjectOperationGate } from "../../runtime-operation-gate";
import type { AgentImageService } from "../agent-image-service";
import type { AgentPackageSources } from "../package-source";
import { watch_agent_process_output, type AgentProcessOutputTail } from "../process-output";
import { is_agent_cancellation } from "../tool-definition";
import { create_image_output, summarize_images } from "../tools/emit-image";
import { create_file_generator } from "../tools/generate-files";
import { create_pdf_printer } from "../tools/print-pdf";
import { create_image_text_renderer } from "../tools/render-image-text";
import { prepare_agent_workspace_changes, type ParsedAgentWorkspaceChanges } from "./changes";
import type { AgentWorkspaceDirectories } from "./directories";
import { AgentWorkspaceFileAccess, is_inside_path } from "./file-access";
import { preview_file_changes } from "./file-changes";
import { AGENT_WORKSPACE_APPLY_REVISION_SECTIONS, agent_workspace_scope_sections } from "./paths";
import { AGENT_WORKSPACE_RUN_ROOT, AGENT_WORKSPACE_WORK_ROOT } from "./runtime/policy";
import { read_translation_target_file } from "./translation-target-file";
import {
  AgentWorkspaceRunError,
  type AgentWorkspaceExecution,
  type AgentWorkspaceRunRequest,
} from "./runtime/runner";
import {
  AgentWorkspaceSnapshotStore,
  workspace_validation_error,
  type ActiveAgentWorkspace,
} from "./snapshot";
import { AgentUploadStore } from "./uploads";

/** 公开失败阶段，供模型恢复与诊断定位使用。 */
enum WorkspaceRunPhase {
  PREPARE_SNAPSHOT = "prepare_snapshot",
  PREPARE_WORKSPACE = "prepare_workspace",
  SAVE_SCRIPT = "save_script",
  EXECUTE = "execute",
}

/** WorkspaceService 调用 Node runner 的唯一可取消端口。 */
export type AgentWorkspaceRunPort = (
  request: AgentWorkspaceRunRequest,
  signal: AbortSignal,
) => Promise<AgentWorkspaceExecution>;

export type AgentWorkspaceImage = Readonly<{ path: string; image: AgentImage }>;

/** 一次工作区执行的输入，`output` 只供界面观察运行中的日志末尾。 */
export type AgentWorkspaceRunInput = Readonly<{
  search?: AgentWorkspaceRunRequest["search"];
  script: string;
  timeoutMs: number;
  doing?: AgentWorkspaceRunRequest["doing"];
  output?: (output: AgentProcessOutputTail) => void;
  onFilesGenerated?: () => void; // 生成成功即通知本轮，即使脚本后续步骤失败。
  subagent?: Readonly<{ workDir: string }>; // 子代理受限执行：日志与脚本落于专属目录并禁用写入型桥接
}>;

type PrepareFlight = {
  promise: Promise<ActiveAgentWorkspace>;
  controller: AbortController;
  waiters: number;
};

/** 当前 Agent 会话磁盘工作区。协调快照增量同步、脚本并发运行、变更独占提交与文件访问。 */
export class AgentWorkspaceService {
  private upload_store: AgentUploadStore | null = null; // 随目录切换重建当前上传登记
  private chat_id: string | null = null; // 当前目录归属，关闭期间解除绑定
  private exclusive_busy = false; // `apply_workspace` 与独占文件保存互斥
  private active_runs = 0; // 当前并发运行中的脚本数，归零前禁止 `apply_workspace` 或覆盖快照
  private prepare_flight: PrepareFlight | null = null; // 并发脚本共用同一次快照与原稿准备
  private readonly native_fs: NativeFs;
  private readonly file_access: AgentWorkspaceFileAccess;
  private readonly snapshots: AgentWorkspaceSnapshotStore;

  /** 注入当前工程读侧、唯一写入口与 Node 脚本端口。 */
  public constructor(
    private readonly options: {
      images: Pick<AgentImageService, "prepare">;
      directories: Pick<AgentWorkspaceDirectories, "path" | "touch">;
      projectPath: string;
      cache: CacheReadPort;
      proofreading: Pick<ProofreadingQueryService, "query_warnings">;
      database: Pick<ProjectDatabase, "read_asset_content" | "read_knowledge">;
      knowledge: Pick<ProjectKnowledgeService, "read">; // 投影与知识页共用补位模板
      runtimeGate: Pick<ProjectOperationGate, "run_agent_project_write">;
      files: Pick<
        ProjectContentService,
        "inspect_sources" | "inspect_file_create" | "apply_file_changes"
      >;
      writeStore: Pick<ProjectWriteStore, "apply_agent_workspace_changes">;
      logManager: Pick<LogWriter, "warning" | "scope">;
      run: AgentWorkspaceRunPort;
      packageSources: Pick<AgentPackageSources, "resolve">;
      generation: Pick<
        TranslationFileGenerationService,
        "generate_staging_files" | "read_output_paths"
      >;
      pdfHost?: PDFHost | undefined;
      imageTextHost?: ImageTextHost | undefined;
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (defaultName: string) => Promise<string | null>;
      nativeFs?: NativeFs;
    },
  ) {
    this.native_fs = options.nativeFs ?? default_native_fs;
    this.file_access = new AgentWorkspaceFileAccess({
      get_root_path: () => this.root_path,
      get_uploads: () => this.uploads,
      exclusive: (action) => this.exclusive(action, true),
      nativeFs: this.native_fs,
      openDirectory: options.openDirectory,
      pickSavePath: options.pickSavePath,
    });
    this.snapshots = new AgentWorkspaceSnapshotStore({
      projectPath: options.projectPath,
      cache: options.cache,
      proofreading: options.proofreading,
      database: options.database,
      knowledge: options.knowledge,
      get_root_path: () => this.root_path,
      nativeFs: this.native_fs,
      get_log: () => this.log,
      invalidate: (scope) => this.file_access.invalidate_scope(scope),
    });
  }

  /** 工作区服务可跨对话复用，告警归属于操作所在的当前对话。 */
  private get log(): Pick<LogWriter, "warning"> {
    const log = this.options.logManager;
    return this.chat_id === null ? log : log.scope({ chat_id: this.chat_id });
  }

  /** 文件入口只取得当前激活会话的上传登记。 */
  public get uploads(): AgentUploadStore {
    if (this.upload_store === null) throw new AppErrors.AppError("project.not_loaded");
    return this.upload_store;
  }

  /** 所有相对路径绑定当前会话目录。 */
  public get root_path(): string {
    if (this.chat_id === null) throw new AppErrors.AppError("project.not_loaded");
    return this.options.directories.path(this.chat_id);
  }

  /** 查询现有文件事实，不触发工作区生成或解析原稿。 */
  public async list_files(): Promise<AgentFileCandidate[]> {
    const counts = new Map<string, number>();
    for (const item of this.options.cache.items.readItems())
      counts.set(item.file_path, (counts.get(item.file_path) ?? 0) + 1);
    return [
      ...this.options.cache.files.readFileEntries().map((file): AgentFileCandidate => ({
        kind: "workspace",
        path: file.file_path,
        count: counts.get(file.file_path) ?? 0,
      })),
      ...(this.upload_store?.list() ?? []).map((file): AgentFileCandidate => ({
        kind: file.imageMimeType === null ? "upload" : "image",
        path: file.path,
        size: file.size,
      })),
    ];
  }

  /** 为聊天链接提供规范路径、显示名和预览类型。 */
  public describe_file(href: unknown): AgentFile {
    return this.file_access.describe_file(href);
  }

  /** 打开目录或将用户确认的文件保存到工作区外。 */
  public activate_path(href: unknown): Promise<AgentWorkspaceLinkResult> {
    return this.file_access.activate_path(href);
  }

  /** 从当前会话读取文档预览。 */
  public read_document(href: unknown): Promise<{ path: string; content: string }> {
    return this.file_access.read_document(href);
  }

  /** 从当前会话读取图片字节和响应类型。 */
  public read_document_image(href: unknown): Promise<{ bytes: Uint8Array; mime: string }> {
    return this.file_access.read_document_image(href);
  }

  /** 在本次对话的工作区读取清单，批译服务只接收独立的目标快照。 */
  public read_translation_targets(
    file: string,
    signal: AbortSignal,
  ): Promise<BatchTranslationTargetSnapshot> {
    return read_translation_target_file(this.native_fs, this.root_path, file, signal);
  }

  /** 关闭会话前先让正在等待用户确认的保存请求失效。 */
  public invalidate_links(): void {
    this.file_access.invalidate_all();
  }

  /** 旧执行必须已经收尾。相对路径、上传与预览共用当前会话目录。 */
  public async activate_chat(
    id: string,
    uploads: readonly AgentFileAttachment[],
    saveUpload: (file: AgentFileAttachment) => Promise<void>,
  ): Promise<void> {
    await this.close();
    this.chat_id = id;
    this.upload_store = new AgentUploadStore(
      this.root_path,
      this.native_fs,
      uploads,
      async (file) => {
        await saveUpload(file);
        await this.options.directories.touch(id);
      },
    );
    // 仅清理数据快照，原稿目录由 ensure_sources 按磁盘清单核对复用或增量重建。
    await this.snapshots.clear_snapshot();
    await Promise.all([
      this.native_fs.make_dir_async(path.join(this.root_path, AGENT_WORKSPACE_WORK_ROOT)),
      this.native_fs.make_dir_async(path.join(this.root_path, "uploads")),
      this.native_fs.write_file(
        path.join(this.root_path, "package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          imports: { "#work/*": `./${AGENT_WORKSPACE_WORK_ROOT}/*` },
        }),
      ),
    ]);
    await this.options.directories.touch(id);
  }

  /** 立即中断请求体读取，关闭流程随后等待句柄释放。 */
  public cancel_uploads(): void {
    this.upload_store?.cancel();
  }

  /** 保留磁盘材料，只失效旧链接、上传身份与内存快照状态。 */
  public async close(): Promise<void> {
    this.prepare_flight?.controller.abort(new AppErrors.AppError("runtime.cancelled"));
    this.invalidate_links();
    await this.upload_store?.close();
    this.upload_store = null;
    this.snapshots.reset_memory();
    this.chat_id = null;
  }

  /** 为子代理预建专属可写目录及独立脚本日志目录，返回工作区相对路径。 */
  public async ensure_subagent_directory(workDir: string): Promise<string> {
    const abs = path.join(this.root_path, workDir);
    await this.native_fs.make_dir_async(path.join(abs, "runs"));
    return abs;
  }

  /** 工具完成、失败或取消后记录本次使用。 */
  private async touch(): Promise<void> {
    if (this.chat_id !== null) await this.options.directories.touch(this.chat_id);
  }

  /** 脚本已完成的写入跨失败和停止保留；多脚本共享单飞快照并发运行，与 `workspace_apply` 互斥。 */
  public async run(
    request: AgentWorkspaceRunInput,
    signal: AbortSignal,
  ): Promise<{ execution: AgentWorkspaceExecution; images: AgentWorkspaceImage[] }> {
    if (this.exclusive_busy) throw new AppErrors.AppError("runtime.busy");
    const image_output = create_image_output(async (image_path, image_signal) => {
      // 图片按本机文件路径读取，与脚本读取范围一致。聊天链接由 file_access 约束。
      const file_path = path.resolve(this.root_path, image_path);
      const stat = this.native_fs.stat(file_path);
      if (!stat.isFile() || stat.size > AGENT_IMAGE_INPUT_MAX_BYTES)
        throw new Error("Image input is not a supported size file.");
      return await this.options.images.prepare(this.native_fs.read_file(file_path), image_signal);
    });
    let phase = WorkspaceRunPhase.PREPARE_SNAPSHOT;
    let entered = false;
    try {
      signal.throwIfAborted();
      const snapshot = await this.prepare_for_run(
        signal,
        request.subagent !== undefined,
        (next) => {
          phase = next;
        },
      );
      if (this.exclusive_busy) throw new AppErrors.AppError("runtime.busy");
      this.active_runs += 1;
      entered = true;
      phase = WorkspaceRunPhase.SAVE_SCRIPT;
      const run_root =
        request.subagent === undefined
          ? AGENT_WORKSPACE_RUN_ROOT
          : `${request.subagent.workDir}/runs`;
      const run_path = `${run_root}/${random_id()}`;
      const script_path = `${run_path}.mjs`;
      await this.native_fs.make_dir_async(path.join(this.root_path, run_root));
      await this.native_fs.write_file(path.join(this.root_path, script_path), request.script);
      signal.throwIfAborted();
      if (!this.snapshots.is_fresh(snapshot)) {
        // 准备期间外部改动工程时，仅在无其他并发脚本且文件修订变化时清理原稿。
        if (
          this.active_runs === 1 &&
          (this.options.cache.readSectionRevisions().files ?? 0) !== (snapshot.revisions.files ?? 0)
        ) {
          await this.snapshots.clear_sources();
        }
        throw workspace_validation_error("agent_workspace_snapshot_project_changed");
      }
      phase = WorkspaceRunPhase.EXECUTE;
      const logs = { stdoutPath: `${run_path}.stdout.log`, stderrPath: `${run_path}.stderr.log` };
      const watch = new AbortController();
      const watching =
        request.output === undefined
          ? undefined
          : watch_agent_process_output(this.root_path, logs, request.output, watch.signal).catch(
              (error: unknown) =>
                // 观察只服务界面，失败不能让执行失败。
                this.log.warning("Agent 执行输出观察失败。", {
                  source: "agent_workspace",
                  error,
                }),
            );
      try {
        const execution = await this.options.run(
          this.build_run_request(request, script_path, logs, image_output),
          signal,
        );
        return { execution, images: image_output.read() };
      } finally {
        watch.abort();
        await watching; // 返回前等观察退出，调用方结算后不会再收到 `output`
      }
    } catch (error) {
      if (is_agent_cancellation(error, signal)) throw error;
      if (error instanceof AgentWorkspaceRunError) {
        throw new AppErrors.AppError("request.validation_failed", {
          cause: error,
          public_details: {
            action: "workspace_run",
            message: error.message,
            ...error.execution,
            ...(image_output.read().length === 0
              ? {}
              : { images: summarize_images(image_output.read()) }),
          },
          diagnostic_context: { reason: "agent_workspace_execution_failed" },
        });
      }
      throw workspace_error_with_action(error, "workspace_run", "agent_workspace_host_failed", {
        phase,
        root: this.root_path,
      });
    } finally {
      if (entered) this.active_runs -= 1;
      await this.touch();
    }
  }

  /** 快照与原稿单飞准备：已就绪直接复用，并发进入共享同一次准备并独立响应各自取消。 */
  private async prepare_for_run(
    signal: AbortSignal,
    restricted: boolean,
    onPhase: (phase: WorkspaceRunPhase) => void,
  ): Promise<ActiveAgentWorkspace> {
    if (this.prepare_flight === null) {
      const ready = this.snapshots.read_ready_snapshot();
      if (ready !== null) {
        if (!restricted) {
          onPhase(WorkspaceRunPhase.PREPARE_WORKSPACE);
          await this.snapshots.ensure_change_directories(signal);
        }
        return ready;
      }
      if (this.active_runs > 0) {
        // 仍有其他并发脚本在读旧快照，禁止原地覆写。
        throw workspace_validation_error("agent_workspace_snapshot_project_changed");
      }
      const controller = new AbortController();
      const flight: PrepareFlight = {
        controller,
        waiters: 0,
        promise: (async () => {
          const snapshot = await this.snapshots.sync_snapshot();
          onPhase(WorkspaceRunPhase.PREPARE_WORKSPACE);
          await this.snapshots.ensure_sources(snapshot, controller.signal);
          await this.snapshots.ensure_change_directories(controller.signal);
          return snapshot;
        })().finally(() => {
          if (this.prepare_flight === flight) this.prepare_flight = null;
        }),
      };
      this.prepare_flight = flight;
    }
    const flight = this.prepare_flight;
    flight.waiters += 1;
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      flight.waiters -= 1;
      // 最后一个等待者也取消时中止共享准备，避免误伤同批其他子代理。
      if (flight.waiters <= 0) flight.controller.abort(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const snapshot = await wait_with_signal(flight.promise, signal);
      signal.throwIfAborted();
      return snapshot;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        flight.waiters -= 1;
      }
    }
  }

  /** 装配单次脚本执行可见的宿主桥接能力。 */
  private build_run_request(
    request: AgentWorkspaceRunInput,
    script_path: string,
    logs: Readonly<{ stdoutPath: string; stderrPath: string }>,
    image_output: ReturnType<typeof create_image_output>,
  ): AgentWorkspaceRunRequest {
    const imageTextHost = this.options.imageTextHost;
    const restricted = request.subagent !== undefined;
    const generate_files = restricted
      ? undefined
      : create_file_generator(this.root_path, this.options.generation);
    return {
      workspacePath: this.root_path,
      scriptPath: script_path,
      ...logs,
      timeoutMs: request.timeoutMs,
      ...(restricted
        ? {
            restricted: true,
            workDirectory: path.join(this.root_path, request.subagent!.workDir),
          }
        : {}),
      emitImage: image_output.emitImage,
      ...(request.search === undefined ? {} : { search: request.search }),
      ...(!restricted && request.doing !== undefined ? { doing: request.doing } : {}),
      packageSource: (source_signal) => this.options.packageSources.resolve(source_signal),
      inspectSources: async (sources, source_signal) => {
        const resolved = sources.map((source) => this.resolve_source_path(source));
        const result = await this.options.files.inspect_sources(resolved, undefined, source_signal);
        return result.map((entry, index) => ({ ...entry, source_path: sources[index]! }));
      },
      ...(generate_files === undefined
        ? {}
        : {
            generateFiles: async (options) => {
              const result = await generate_files(options);
              request.onFilesGenerated?.();
              return result;
            },
          }),
      ...(imageTextHost && {
        renderImageText: create_image_text_renderer({
          root: this.root_path,
          nativeFs: this.native_fs,
          host: imageTextHost,
        }),
      }),
      getOutputPaths: this.options.generation.read_output_paths.bind(this.options.generation),
      printPDF: create_pdf_printer({
        root: this.root_path,
        nativeFs: this.native_fs,
        pdfHost: this.options.pdfHost,
      }),
    };
  }

  /** 内容批次在写事务内校验并提交，文件批次先检查整批清单，避免提前改写来源。 */
  public async apply_workspace(): Promise<JsonRecord> {
    return await this.exclusive(async () => {
      const active = this.snapshots.require_active();
      if (!this.snapshots.has_same_language(active)) {
        await this.snapshots.clear_changes();
        throw workspace_validation_error("agent_workspace_stale");
      }
      let parsed: ParsedAgentWorkspaceChanges;
      try {
        parsed = await prepare_agent_workspace_changes({
          nativeFs: this.native_fs,
          workspacePath: this.root_path,
        });
      } catch (error) {
        await this.snapshots.clear_snapshot();
        throw workspace_error_with_action(
          error,
          "workspace_run",
          "agent_workspace_apply_prepare_failed",
        );
      }
      // 有文件记录（含坏行）就整批处理，仅工程知识不依赖资产归属，可以随文件提交。
      if (
        Object.values(parsed.files).some((rows) => rows.length > 0) ||
        parsed.rejected.some((row) => row.scope === "files")
      ) {
        return this.apply_files(active, parsed);
      }

      const { batch, rejected } = parsed;
      const has_content_changes =
        batch.knowledge.length > 0 ||
        batch.items.length > 0 ||
        batch.prompts.length > 0 ||
        batch.quality_rules.length > 0 ||
        workspace_quality_kinds(batch).length > 0;
      if (!has_content_changes) return this.finish_apply({}, rejected);

      const ack = await this.commit(() =>
        this.options.writeStore.apply_agent_workspace_changes({
          projectPath: this.options.projectPath,
          source: "agent_workspace_apply",
          batch,
        }),
      );
      return this.finish_apply(
        ack.applied,
        rejected.concat(classify_rejections(ack.rejected, active.revisions, ack.previousRevisions)),
        ack.sectionRevisions,
      );
    });
  }

  /** 清单由工作区拥有，只有生效或基线漂移才清空。清理失败不得让已提交的批次被再次执行。 */
  private async finish_apply(
    applied: AgentWorkspaceAppliedSummary,
    rejected: AgentWorkspaceRejectedChange[],
    revisions = this.options.cache.readSectionRevisions(),
    directory_changes: string[] = [],
  ): Promise<JsonRecord> {
    const committed = Object.keys(applied).length > 0; // 回执只包含实际生效的领域。
    let status = committed ? "applied" : "unchanged";
    if (rejected.length > 0) status = committed ? "partial" : "rejected";
    const cleared = committed || rejected.some(is_drift);
    if (cleared) {
      try {
        await this.snapshots.clear_changes();
      } catch (cause) {
        throw new AppErrors.AppError(committed ? "data.committed_sync_failed" : "file.io_failed", {
          cause,
          public_details: { action: "workspace_run", committed, directory_changes },
        });
      }
    }
    return {
      status,
      applied,
      rejected,
      cleared,
      revisions: pick_apply_revisions(revisions),
      ...(directory_changes.length ? { directory_changes } : {}),
    };
  }

  /** 相对来源只开放用户上传与运行工作材料，解析后复核目录边界。 */
  private resolve_source_path(source: string): string {
    if (path.isAbsolute(source)) return source;
    const normalized = source.replaceAll("\\", "/");
    const target = path.resolve(this.root_path, normalized);
    const [folder] = normalized.split("/");
    if (
      (folder !== "uploads" && folder !== "work") ||
      !is_inside_path(path.join(this.root_path, folder), target)
    )
      throw workspace_validation_error("invalid_source_path");
    return target;
  }

  /** 文件与附带的工程知识共用一次提交，来源准备失败时仍须报告已改动的目录。 */
  private async apply_files(
    active: ActiveAgentWorkspace,
    parsed: ParsedAgentWorkspaceChanges,
  ): Promise<JsonRecord> {
    let preview: Awaited<ReturnType<typeof preview_file_changes>>;
    let knowledge_update: KnowledgeFile | null = null;
    try {
      preview = await preview_file_changes({
        parsed,
        current: this.options.cache.files
          .readFileEntries()
          .map((file) => ({ path: file.file_path, file_type: file.file_type })),
        stale:
          (active.revisions.files ?? 0) !== (this.options.cache.readSectionRevisions().files ?? 0),
        resolve: (source) => this.resolve_source_path(source),
        inspect: this.options.files.inspect_sources.bind(this.options.files),
        inspect_create: this.options.files.inspect_file_create.bind(this.options.files),
      });
      // 文件与知识整批成败，准备来源前先按内容批次的规则合并同一篇知识的多行意图。
      if (!preview.rejected.length && parsed.batch.knowledge.length) {
        const knowledge = resolve_agent_workspace_knowledge(
          parsed.batch.knowledge,
          await this.options.database.read_knowledge(this.options.projectPath),
        );
        preview.rejected.push(...knowledge.rejected);
        knowledge_update = knowledge.change;
      }
    } catch (error) {
      await this.snapshots.clear_snapshot();
      throw workspace_error_with_action(
        error,
        "workspace_run",
        "agent_workspace_apply_preview_failed",
      );
    }
    if (preview.rejected.length)
      return this.finish_apply(
        {},
        classify_rejections(
          preview.rejected,
          active.revisions,
          this.options.cache.readSectionRevisions(),
        ),
      );
    const result = await this.commit((signal) =>
      this.options.files.apply_file_changes({
        projectPath: this.options.projectPath,
        source: "agent_workspace_apply",
        expectedSectionRevisions: { files: active.revisions.files ?? 0 },
        revisionSections: ["files"],
        sourcePaths: [...parsed.files.creates, ...parsed.files.replaces]
          .filter((row) => path.isAbsolute(row.source_path))
          .map((row) => row.source_path),
        ...(knowledge_update && { knowledgeUpdate: knowledge_update }),
        creates: preview.files.creates,
        replaces: preview.files.replaces,
        updates: preview.files.updates,
        deletes: preview.files.deletes.map((row) => row.file_path),
        signal,
      }),
    );
    if (result.kind === "source_failed") {
      const rejected = result.failures.map(
        ({ op, record, message }): AgentWorkspaceRejectedChange => {
          const entry = (op === "create" ? parsed.files.creates : parsed.files.replaces)[record]!;
          return {
            scope: "files",
            op,
            line: entry.line,
            source_path: entry.source_path,
            ...(entry.file_path === undefined ? {} : { file_path: entry.file_path }),
            reason: "source_failed",
            message,
          };
        },
      );
      return this.finish_apply({}, rejected, undefined, result.directory_changes);
    }
    return this.finish_apply(
      {
        files: result.files,
        ...(result.knowledgeUpdated ? { knowledge: { updated: 1 } } : {}),
      },
      [],
      result.sectionRevisions,
      result.directory_changes,
    );
  }

  /** 两类批次共用工程写入锁。已提交但同步失败时废弃快照，防止重试同一批次。 */
  private async commit<T>(write: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      return await this.options.runtimeGate.run_agent_project_write(write);
    } catch (error) {
      if (AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed") {
        await this.snapshots.clear_snapshot();
        throw error;
      }
      throw workspace_error_with_action(error, "workspace_apply");
    }
  }

  /** 进程内独占边界：默认与在途脚本及快照准备互斥；`allow_during_runs` 供同步文件保存使用。 */
  private async exclusive<T>(action: () => Promise<T>, allow_during_runs = false): Promise<T> {
    if (
      this.exclusive_busy ||
      this.prepare_flight !== null ||
      (!allow_during_runs && this.active_runs > 0)
    )
      throw new AppErrors.AppError("runtime.busy");
    this.exclusive_busy = true;
    try {
      return await action();
    } finally {
      this.exclusive_busy = false;
    }
  }
}

/** AgentService 通过工作区公开操作管理生命周期、执行工具与交付文件。 */
export type AgentWorkspacePort = Pick<
  AgentWorkspaceService,
  | "root_path"
  | "list_files"
  | "run"
  | "apply_workspace"
  | "ensure_subagent_directory"
  | "activate_chat"
  | "close"
  | "cancel_uploads"
  | "activate_path"
  | "read_document"
  | "read_document_image"
  | "read_translation_targets"
  | "describe_file"
  | "invalidate_links"
> & {
  uploads: Pick<AgentUploadStore, "upload" | "find_by_path" | "read_image" | "open">;
};

/** 共享 Promise 各自按调用方 signal 结束等待，不污染其他等待者。 */
function wait_with_signal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** 只有目标缺失和指纹不符可能来自外部改动。 */
function is_drift({ reason }: AgentWorkspaceRejectedChange): boolean {
  return reason === "fp_mismatch" || reason === "target_missing";
}

/** 预演和事务都按各自读取时的修订分类，同一分区未变时应修正输入并保留清单。 */
function classify_rejections(
  rows: AgentWorkspaceRejectedChange[],
  baseline: ProjectDataSectionRevisions,
  current: ProjectDataSectionRevisions,
): AgentWorkspaceRejectedChange[] {
  return rows.map((row) =>
    is_drift(row) &&
    agent_workspace_scope_sections(row.scope).every(
      (section) => (baseline[section] ?? 0) === (current[section] ?? 0),
    )
      ? { ...row, reason: "invalid_change" }
      : row,
  );
}

/** apply 回执公开本工具可能改变的全部工程分区修订。 */
function pick_apply_revisions(revisions: ProjectDataSectionRevisions): JsonRecord {
  return Object.fromEntries(
    AGENT_WORKSPACE_APPLY_REVISION_SECTIONS.map((section) => [section, revisions[section] ?? 0]),
  );
}

/** 统一包装一次异常并保留原始 `cause`。运行失败提供阶段与安全的 IO 定位信息。 */
function workspace_error_with_action(
  error: unknown,
  action: "workspace_run" | "workspace_apply",
  reason?: string,
  run?: Readonly<{ phase: WorkspaceRunPhase; root: string }>,
): AppErrors.AppError {
  const app_error = AppErrors.is_app_error(error) ? error : null;
  let code: AppErrors.AppErrorCode = app_error?.code ?? "runtime.internal_invariant";
  const details: JsonRecord = { ...app_error?.public_details, action };
  if (run !== undefined) {
    details["phase"] = run.phase;
    const system = error instanceof Error ? (error as NodeJS.ErrnoException) : null;
    if (
      app_error === null &&
      typeof system?.code === "string" &&
      typeof system.syscall === "string"
    ) {
      code = system.code === "ENOENT" ? "file.not_found" : "file.io_failed";
      details["system_code"] = system.code;
      details["operation"] = system.syscall;
      // 只公开工作区内的相对路径，部署目录与外部链接目标由原始 cause 提供诊断。
      if (typeof system.path === "string") {
        const target = path.resolve(run.root, system.path);
        if (is_inside_path(run.root, target))
          details["path"] = path.relative(run.root, target).split(path.sep).join("/");
      }
    }
  }
  return new AppErrors.AppError(code, {
    cause: error,
    public_details: details,
    diagnostic_context: {
      ...app_error?.diagnostic_context,
      ...(reason === undefined ? {} : { reason }),
      ...(run === undefined ? {} : { phase: run.phase }),
    },
  });
}
