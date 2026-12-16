import path from "node:path";

import { type JsonRecord } from "../../../domain/json";
import type { QualityRuleKind } from "../../../domain/quality";
import { default_native_fs, type NativeFs } from "../../../native/native-fs";
import type {
  AgentFileAttachment,
  AgentPendingWriteSummary,
  AgentWorkspaceLinkResult,
} from "../../../shared/agent";
import { AGENT_IMAGE_INPUT_MAX_BYTES, type AgentImage } from "../../../shared/agent-image";
import type { AgentFileCandidate } from "../../../shared/agent-reference";
import type { AgentFile } from "../../../shared/agent-workspace-file";
import * as AppErrors from "../../../shared/error";
import type { ImageTextHost } from "../../../shared/image-text";
import type { PDFHost } from "../../../shared/pdf";
import type { ProjectDataSectionRevisions } from "../../../shared/project-event";
import type { KnowledgeFile } from "../../../shared/project-knowledge";
import { random_id } from "../../../shared/utils/identifier";
import type { AppPathService } from "../../app/app-path-service";
import type { CacheReadPort } from "../../cache/cache-types";
import type { ProjectDatabase } from "../../database/database-operations";
import type { TranslationFileGenerationService } from "../../file/translation-file-generation-service";
import type { LogWriter } from "../../log/log-manager";
import {
  derive_agent_workspace_apply_status,
  has_agent_workspace_applied_changes,
  workspace_quality_kinds,
  resolve_agent_workspace_knowledge,
  resolve_agent_workspace_writes,
  type AgentWorkspaceAppliedSummary,
  type AgentWorkspaceCurrentFacts,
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
import { AgentWorkspaceDirectories } from "./directories";
import { AgentWorkspaceFileAccess, is_inside_path } from "./file-access";
import { preview_file_changes } from "./file-changes";
import { AGENT_WORKSPACE_APPLY_REVISION_SECTIONS, agent_workspace_scope_sections } from "./paths";
import { AGENT_WORKSPACE_RUN_ROOT, AGENT_WORKSPACE_WORK_ROOT } from "./runtime/policy";
import {
  AgentWorkspaceRunError,
  type AgentWorkspaceExecution,
  type AgentWorkspaceRunRequest,
} from "./runtime/runner";
import {
  AgentWorkspaceSnapshotStore,
  workspace_validation_error,
  project_workspace_prompts,
  project_workspace_quality_rules_state,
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
}>;

/** 当前 Agent 会话磁盘工作区。协调快照增量同步、脚本运行、变更提交与文件访问。 */
export class AgentWorkspaceService {
  private upload_store: AgentUploadStore | null = null; // 随目录切换重建当前上传登记
  private chat_id: string | null = null; // 当前目录归属，关闭期间解除绑定
  private busy = false; // snapshot、script 与 apply 共用的进程内互斥
  private readonly native_fs: NativeFs;
  private readonly directories: AgentWorkspaceDirectories;
  private readonly file_access: AgentWorkspaceFileAccess;
  private readonly snapshots: AgentWorkspaceSnapshotStore;

  /** 注入当前工程读侧、唯一写入口与 Node 脚本端口。 */
  public constructor(
    private readonly options: {
      images: Pick<AgentImageService, "prepare">;
      paths: Pick<AppPathService, "get_agent_workspace_root_dir">;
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
    this.directories = new AgentWorkspaceDirectories(
      options.paths.get_agent_workspace_root_dir(),
      this.native_fs,
      (error) =>
        this.log.warning("Agent 工作区目录操作失败。", {
          source: "agent_workspace",
          error,
        }),
    );
    this.file_access = new AgentWorkspaceFileAccess({
      get_root_path: () => this.root_path,
      get_uploads: () => this.uploads,
      exclusive: (action) => this.exclusive(action),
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
    return this.directories.path(this.chat_id);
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
        await this.directories.touch(id);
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
    await this.directories.touch(id);
  }

  /** 立即中断请求体读取，关闭流程随后等待句柄释放。 */
  public cancel_uploads(): void {
    this.upload_store?.cancel();
  }

  /** 保留磁盘材料，只失效旧链接、上传身份与内存快照状态。 */
  public async close(): Promise<void> {
    this.invalidate_links();
    await this.upload_store?.close();
    this.upload_store = null;
    this.snapshots.reset_memory();
    this.chat_id = null;
  }

  /** 工具完成、失败或取消后记录本次使用。 */
  private async touch(): Promise<void> {
    if (this.chat_id !== null) await this.directories.touch(this.chat_id);
  }

  /** 脚本已完成的写入跨失败和停止保留，阶段更新由本次执行借用会话写入口。 */
  public async run(
    request: AgentWorkspaceRunInput,
    signal: AbortSignal,
  ): Promise<{ execution: AgentWorkspaceExecution; images: AgentWorkspaceImage[] }> {
    return await this.exclusive(async () => {
      const image_output = create_image_output(async (image_path, image_signal) => {
        // 图片按本机文件路径读取，与脚本读取范围一致。聊天链接由 file_access 约束。
        const file_path = path.resolve(this.root_path, image_path);
        const stat = this.native_fs.stat(file_path);
        if (!stat.isFile() || stat.size > AGENT_IMAGE_INPUT_MAX_BYTES)
          throw new Error("Image input is not a supported size file.");
        return await this.options.images.prepare(this.native_fs.read_file(file_path), image_signal);
      });
      let phase = WorkspaceRunPhase.PREPARE_SNAPSHOT;
      try {
        signal.throwIfAborted();
        const snapshot = await this.snapshots.sync_snapshot();
        phase = WorkspaceRunPhase.PREPARE_WORKSPACE;
        await this.snapshots.ensure_sources(snapshot, signal);
        await this.snapshots.ensure_change_directories(signal);
        phase = WorkspaceRunPhase.SAVE_SCRIPT;
        const run_path = `${AGENT_WORKSPACE_RUN_ROOT}/${random_id()}`;
        const script_path = `${run_path}.mjs`;
        await this.native_fs.write_file(path.join(this.root_path, script_path), request.script);
        signal.throwIfAborted();
        if (!this.snapshots.is_fresh(snapshot)) {
          // 准备期间外部改动工程时，仅在文件修订变化时清理原稿，其余分区由下次 sync_snapshot 增量同步。
          if (
            (this.options.cache.readSectionRevisions().files ?? 0) !==
            (snapshot.revisions.files ?? 0)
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
        await this.touch();
      }
    });
  }

  /** 装配单次脚本执行可见的宿主桥接能力。 */
  private build_run_request(
    request: AgentWorkspaceRunInput,
    script_path: string,
    logs: Readonly<{ stdoutPath: string; stderrPath: string }>,
    image_output: ReturnType<typeof create_image_output>,
  ): AgentWorkspaceRunRequest {
    const imageTextHost = this.options.imageTextHost;
    const generate_files = create_file_generator(this.root_path, this.options.generation);
    return {
      workspacePath: this.root_path,
      scriptPath: script_path,
      ...logs,
      timeoutMs: request.timeoutMs,
      emitImage: image_output.emitImage,
      ...(request.search === undefined ? {} : { search: request.search }),
      ...(request.doing === undefined ? {} : { doing: request.doing }),
      packageSource: (source_signal) => this.options.packageSources.resolve(source_signal),
      inspectSources: async (sources, source_signal) => {
        const resolved = sources.map((source) => this.resolve_source_path(source));
        const result = await this.options.files.inspect_sources(resolved, undefined, source_signal);
        return result.map((entry, index) => ({ ...entry, source_path: sources[index]! }));
      },
      generateFiles: async (options) => {
        const result = await generate_files(options);
        request.onFilesGenerated?.();
        return result;
      },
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

  /** 按审批模式提交准备好的变更；免审批路径跳过缓存预演直接单次入事务。 */
  public async apply_workspace(
    request_approval?: (summary: AgentPendingWriteSummary) => Promise<void>,
  ): Promise<JsonRecord> {
    return await this.exclusive(async () => {
      const active = this.snapshots.require_active();
      const projectPath = this.options.projectPath;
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
        return this.apply_files(active, parsed, request_approval);
      }

      let batch = parsed.batch;
      let rejected = parsed.rejected;
      const needs_review =
        batch.items.length > 0 ||
        batch.prompts.length > 0 ||
        batch.quality_rules.length > 0 ||
        workspace_quality_kinds(batch).length > 0;
      if (!needs_review && !batch.knowledge.length) return this.finish_apply({}, rejected);

      // 自动模式和纯知识批次直接在事务内校验。人工审批只展示实际变化，提交时复核获批候选。
      if (request_approval && needs_review) {
        let preview: ReturnType<typeof resolve_agent_workspace_writes>;
        try {
          const current = await this.read_preview_facts(projectPath, batch);
          preview = resolve_agent_workspace_writes({ batch, current });
        } catch (error) {
          await this.snapshots.clear_snapshot();
          throw workspace_error_with_action(
            error,
            "workspace_run",
            "agent_workspace_apply_preview_failed",
          );
        }
        rejected = rejected.concat(
          classify_rejections(
            preview.rejected,
            active.revisions,
            this.options.cache.readSectionRevisions(),
          ),
        );
        if (!has_agent_workspace_applied_changes(preview.applied))
          return this.finish_apply({}, rejected);
        if (Object.keys(preview.applied).some((scope) => scope !== "knowledge"))
          await request_approval(summarize_applied_changes(preview.applied));
        batch = preview.candidates;
      }

      let ack: Awaited<ReturnType<ProjectWriteStore["apply_agent_workspace_changes"]>>;
      try {
        ack = await this.options.runtimeGate.run_agent_project_write(() =>
          this.options.writeStore.apply_agent_workspace_changes({
            projectPath,
            source: "agent_workspace_apply",
            batch,
          }),
        );
      } catch (error) {
        if (AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed") {
          await this.snapshots.clear_snapshot();
          throw error;
        }
        throw workspace_error_with_action(error, "workspace_apply");
      }
      rejected = rejected.concat(
        classify_rejections(ack.rejected, active.revisions, ack.previousRevisions),
      );
      return this.finish_apply(ack.applied, rejected, ack.sectionRevisions);
    });
  }

  /** 清单由工作区拥有，只有生效或基线漂移才清空。清理失败不得让已提交的批次被再次执行。 */
  private async finish_apply(
    applied: AgentWorkspaceAppliedSummary,
    rejected: AgentWorkspaceRejectedChange[],
    revisions = this.options.cache.readSectionRevisions(),
    directory_changes: string[] = [],
  ): Promise<JsonRecord> {
    const committed = has_agent_workspace_applied_changes(applied);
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
      status: derive_agent_workspace_apply_status(applied, rejected),
      applied,
      rejected,
      cleared,
      revisions: pick_apply_revisions(revisions),
      ...(directory_changes.length ? { directory_changes } : {}),
    };
  }

  /** 只加载本批实际涉及的缓存事实用于人工审批前预演。 */
  private async read_preview_facts(
    project_path: string,
    batch: ParsedAgentWorkspaceChanges["batch"],
  ): Promise<AgentWorkspaceCurrentFacts> {
    const quality_kinds = workspace_quality_kinds(batch);
    const need_quality_rules = batch.quality_rules.length > 0;
    const knowledge = batch.knowledge.length
      ? await this.options.database.read_knowledge(project_path)
      : null;
    const quality_block =
      quality_kinds.length > 0 || need_quality_rules
        ? this.options.cache.quality.readBlock()
        : null;
    const prompts_block =
      batch.prompts.length > 0 || need_quality_rules
        ? this.options.cache.prompts.readBlock()
        : null;
    return {
      knowledge,
      items: [...new Set(batch.items.map((item) => item.item_id))].flatMap(
        (id) => this.options.cache.items.readItem(id) ?? [],
      ),
      quality:
        quality_block === null
          ? {}
          : Object.fromEntries(quality_kinds.map((kind) => [kind, quality_block[kind].entries])),
      prompts: prompts_block ? project_workspace_prompts(prompts_block) : {},
      quality_rules:
        quality_block && prompts_block && need_quality_rules
          ? project_workspace_quality_rules_state(quality_block, prompts_block)
          : null,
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

  /** 文件批次先完整预演，再审批和提交；按漂移或生效语义清空 changes 并保留未变快照。 */
  private async apply_files(
    active: ActiveAgentWorkspace,
    parsed: ParsedAgentWorkspaceChanges,
    approve?: (summary: AgentPendingWriteSummary) => Promise<void>,
  ): Promise<JsonRecord> {
    let preview: Awaited<ReturnType<typeof preview_file_changes>>;
    let knowledge_update: KnowledgeFile | undefined;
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
      // 文件与知识整批成败，审批前先按内容批次的规则合并同一篇知识的多行意图。
      if (!preview.rejected.length && parsed.batch.knowledge.length) {
        const knowledge = resolve_agent_workspace_knowledge(
          parsed.batch.knowledge,
          await this.options.database.read_knowledge(this.options.projectPath),
        );
        preview.rejected.push(...knowledge.rejected);
        const candidate = knowledge.candidates[0];
        if (candidate) knowledge_update = { fp: candidate.fp, text: candidate.text };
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
    await approve?.({
      ...summarize_applied_changes({}),
      files:
        preview.created +
        preview.files.replaces.length +
        preview.files.updates.length +
        preview.files.deletes.length,
    });
    try {
      const result = await this.options.runtimeGate.run_agent_project_write((signal) =>
        this.options.files.apply_file_changes({
          projectPath: this.options.projectPath,
          source: "agent_workspace_apply",
          expectedSectionRevisions: { files: active.revisions.files ?? 0 },
          revisionSections: ["files"],
          sourcePaths: [...parsed.files.creates, ...parsed.files.replaces]
            .filter((row) => path.isAbsolute(row.source_path))
            .map((row) => row.source_path),
          ...(knowledge_update === undefined ? {} : { knowledgeUpdate: knowledge_update }),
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
    } catch (error) {
      if (AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed") {
        await this.snapshots.clear_snapshot();
        throw error;
      }
      throw workspace_error_with_action(error, "workspace_apply");
    }
  }

  /** 准备、执行与应用共用串行边界，防止固定目录被并发刷新。 */
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.busy) throw new AppErrors.AppError("runtime.busy");
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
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
  | "activate_chat"
  | "close"
  | "cancel_uploads"
  | "activate_path"
  | "read_document"
  | "read_document_image"
  | "describe_file"
  | "invalidate_links"
> & {
  uploads: Pick<AgentUploadStore, "upload" | "find_by_path" | "read_image" | "open">;
};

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

/** 审批摘要只统计预演实际候选对象。 */
function summarize_applied_changes(
  applied: AgentWorkspaceAppliedSummary,
): AgentPendingWriteSummary {
  const quality = applied.quality ?? {};
  const rules = applied.quality_rules ?? {};
  const count_quality = (kind: QualityRuleKind): number => {
    const summary = quality[kind];
    const entries = summary === undefined ? 0 : summary.created + summary.updated + summary.deleted;
    return entries + (rules[kind] === undefined ? 0 : 1);
  };
  return {
    knowledge: applied.knowledge?.updated ?? 0,
    files: 0,
    items: applied.items?.updated ?? 0,
    glossary: count_quality("glossary"),
    textPreserve: count_quality("text_preserve"),
    preReplacement: count_quality("pre_replacement"),
    postReplacement: count_quality("post_replacement"),
    prompts:
      (applied.prompts?.updated.length ?? 0) + (rules.translation_prompt === undefined ? 0 : 1),
  };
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
