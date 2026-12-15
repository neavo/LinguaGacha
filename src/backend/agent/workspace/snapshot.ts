import path from "node:path";
import { pipeline } from "node:stream/promises";

import { read_json_integer, type JsonRecord } from "../../../domain/json";
import type { Static } from "typebox";
import {
  PROMPT_KINDS,
  TRANSLATION_PROMPT,
  type ProjectPrompts,
  type PromptKind,
} from "../../../domain/prompt";
import {
  QUALITY_RULE_KINDS,
  type QualityRuleKind,
  type QualityRuleEntry,
} from "../../../domain/quality";
import type { NativeFs } from "../../../native/native-fs";
import * as AppErrors from "../../../shared/error";
import {
  is_same_section_revisions,
  type ProjectDataSection,
  type ProjectDataSectionRevisions,
} from "../../../shared/project-event";
import {
  PROOFREADING_WARNING_CODES,
  type ProofreadingClientItem,
} from "../../../shared/proofreading/proofreading-types";
import { JsonTool } from "../../../shared/utils/json-tool";
import type { CacheReadPort } from "../../cache/cache-types";
import type { ProjectDatabase } from "../../database/database-operations";
import type { LogWriter } from "../../log/log-manager";
import {
  project_agent_workspace_item,
  project_agent_workspace_prompt,
  project_agent_workspace_quality_entry,
  project_agent_workspace_quality_rules,
  type AgentWorkspaceQualityRulesState,
} from "../../project/agent-workspace-write";
import type { QualityRuleBlock } from "../../../shared/quality/quality-rule-state";
import type { ProjectKnowledgeService } from "../../project/project-knowledge-service";
import type { ProofreadingQueryService } from "../../proofreading/proofreading-query-service";
import {
  AGENT_WORKSPACE_CHANGE_DIRECTORIES,
  AGENT_WORKSPACE_PATHS,
  AGENT_WORKSPACE_QUALITY_ENTRY_PATHS,
  AGENT_WORKSPACE_SNAPSHOT_TARGETS,
} from "./paths";

import type { AgentWorkspaceWarning, AGENT_WORKSPACE_PROJECT_META_SCHEMA } from "./schema";
import { write_agent_workspace_sources, type WorkspaceSourceResult } from "./sources";

const JSONL_CHUNK_CHARS = 128 * 1024; // 按字符串长度分块，避免为限流额外编码每一行。
type ProjectMeta = Static<typeof AGENT_WORKSPACE_PROJECT_META_SCHEMA>;

export type ActiveAgentWorkspace = Readonly<{
  revisions: ProjectDataSectionRevisions;
  meta: ProjectMeta; // 复用已发布的文件顺序和计数，刷新其它分区时无需读取全部条目。
}>;

/** `sources` 只跟随本工作区所属工程的文件修订。 */
type AgentWorkspaceSourceCache = {
  filesRevision: number; // 只在源资产集合变化时重新生成
  assets: Map<string, WorkspaceSourceResult>; // 只保留仍有问题或待重试的记录。
  pending: ProjectMeta["files"];
};

/** 工作区保留正文覆盖事实，null 表示继承当前内置模板。 */
export function project_workspace_prompts(
  block: ProjectPrompts,
): Record<PromptKind, string | null> {
  return {
    [TRANSLATION_PROMPT.store_key]: block[TRANSLATION_PROMPT.store_key].text,
  };
}

/** 从工程缓存切片投影质量规则与翻译提示词的生效状态，供快照与预演共用。 */
export function project_workspace_quality_rules_state(
  quality: QualityRuleBlock,
  prompts: ProjectPrompts,
): AgentWorkspaceQualityRulesState {
  return {
    glossary: quality.glossary.enabled,
    text_preserve: quality.text_preserve.mode,
    pre_replacement: quality.pre_replacement.enabled,
    post_replacement: quality.post_replacement.enabled,
    translation_prompt: prompts[TRANSLATION_PROMPT.store_key].enabled,
  };
}

/** 按工作区 Schema 投影条目身份和校对证据；序列化立即消费时无需深拷贝。 */
function project_agent_workspace_warning(item: ProofreadingClientItem): AgentWorkspaceWarning {
  return {
    item_id: read_json_integer(item.item_id, 0),
    warnings: item.warnings,
    glossary_applications: item.glossary_applications,
  };
}

/** 维护工作区按分区增量刷新的只读快照与原稿投影。 */
export class AgentWorkspaceSnapshotStore {
  private active: ActiveAgentWorkspace | null = null;
  private source_cache: AgentWorkspaceSourceCache | null = null;

  /** 文件系统固定，对话目录与日志随会话切换。 */
  public constructor(
    private readonly options: {
      projectPath: string;
      cache: CacheReadPort;
      proofreading: Pick<ProofreadingQueryService, "query_warnings">;
      database: Pick<ProjectDatabase, "read_asset_content">;
      knowledge: Pick<ProjectKnowledgeService, "read">;
      get_root_path: () => string;
      nativeFs: NativeFs;
      get_log: () => Pick<LogWriter, "warning">;
      invalidate: (scope: "snapshot" | "sources") => void;
    },
  ) {}

  /** 重置内存追踪状态，供会话关闭调用。 */
  public reset_memory(): void {
    this.active = null;
    this.source_cache = null;
  }

  /** 返回当前活动快照基线，缺失时要求先经 `workspace_run` 建立。 */
  public require_active(): ActiveAgentWorkspace {
    if (this.active === null) {
      throw workspace_validation_error("agent_workspace_missing");
    }
    return this.active;
  }

  /** 翻译方向变化需要重新准备整批变更。 */
  public has_same_language(
    active: ActiveAgentWorkspace,
    language: Pick<
      ProjectMeta,
      "source_language" | "target_language"
    > = this.options.cache.settings.readBlock(),
  ): boolean {
    return (
      language.source_language === active.meta.source_language &&
      language.target_language === active.meta.target_language
    );
  }

  /** 检查工程修订是否仍与给定快照一致。 */
  public is_fresh(active: ActiveAgentWorkspace): boolean {
    return is_same_section_revisions(this.options.cache.readSectionRevisions(), active.revisions);
  }

  /** 按分区修订增量刷新工作区快照，未变动的数据集保留磁盘文件不重写。 */
  public async sync_snapshot(): Promise<ActiveAgentWorkspace> {
    const root_path = this.options.get_root_path();
    const native_fs = this.options.nativeFs;
    const current = this.active;
    const revisions = this.options.cache.readSectionRevisions();
    if (current && is_same_section_revisions(revisions, current.revisions)) return current;
    const { source_language, target_language } = this.options.cache.settings.readBlock();
    const changed = (section: ProjectDataSection) =>
      !current || (revisions[section] ?? 0) !== (current.revisions[section] ?? 0);
    const refresh_items = changed("items") || changed("files");
    const refresh_warnings =
      refresh_items || changed("quality") || changed("proofreading") || changed("project");
    const files =
      !current || changed("files")
        ? this.options.cache.files
            .readFileEntries()
            .map(({ file_path, file_type }) => ({ file_path, file_type }))
        : current.meta.files;
    const items = refresh_items ? this.options.cache.items.readItems() : null;
    if (items) {
      const order = new Map(files.map((file, i) => [file.file_path, i]));
      items.sort(
        (a, b) =>
          (order.get(a.file_path) ?? 0) - (order.get(b.file_path) ?? 0) ||
          a.row_number - b.row_number ||
          a.item_id - b.item_id,
      );
    }
    const quality = changed("quality") ? this.options.cache.quality.readBlock() : null;
    const prompts_block = changed("prompts") ? this.options.cache.prompts.readBlock() : null;
    const prompts = prompts_block ? project_workspace_prompts(prompts_block) : null;
    // 两个分区共用一个指纹，任一变化都要用同一时刻的状态重新计算。
    const quality_rules =
      !current || quality || prompts_block
        ? project_agent_workspace_quality_rules(
            project_workspace_quality_rules_state(
              quality ?? this.options.cache.quality.readBlock(),
              prompts_block ?? this.options.cache.prompts.readBlock(),
            ),
          )
        : current.meta.quality_rules;
    const [warning_result, knowledge] = await Promise.all([
      refresh_warnings
        ? this.options.proofreading.query_warnings({
            warning_types: [...PROOFREADING_WARNING_CODES],
            keywords: [],
            scope: "all",
            offset: 0,
            limit: Number.MAX_SAFE_INTEGER,
          })
        : null,
      changed("knowledge") ? this.options.knowledge.read(this.options.projectPath) : null,
    ]);

    // 校对可能在工程更新前开始计算，单独核对它采用的事实版本。
    if (
      !is_same_section_revisions(this.options.cache.readSectionRevisions(), revisions) ||
      (warning_result !== null &&
        !(["items", "quality", "proofreading"] as const).every(
          (section) =>
            (warning_result.sectionRevisions[section] ?? 0) === (revisions[section] ?? 0),
        ))
    ) {
      throw workspace_validation_error("agent_workspace_snapshot_dependencies_changed");
    }

    // 首次同步读取所有分区，增量同步只从已发布的元数据补齐未读字段。
    const previous = current?.meta;
    const meta: ProjectMeta = {
      knowledge: knowledge ? { fp: knowledge.fp } : previous!.knowledge,
      source_language,
      target_language,
      quality_rules,
      files,
      counts: {
        ...(Object.fromEntries(
          QUALITY_RULE_KINDS.map((kind) => [
            kind,
            quality ? quality[kind].entries.length : previous!.counts[kind],
          ]),
        ) as Record<QualityRuleKind, number>),
        files: files.length,
        items: items?.length ?? previous!.counts.items,
        items_with_warnings:
          warning_result?.data.items.length ?? previous!.counts.items_with_warnings,
      },
    };
    // 首次生成或上次清理失败时先撤掉旧清单。切换翻译方向也会使整批意图失效。
    const reset_changes = !current || !this.has_same_language(current, meta);
    if (reset_changes) await this.clear_changes();
    else this.options.invalidate("snapshot");
    const target = (relative: string) => path.join(root_path, relative);
    const tasks: Promise<void>[] = [
      write_json_file(native_fs, target(AGENT_WORKSPACE_PATHS.projectMeta), meta),
    ];
    if (knowledge)
      tasks.push(native_fs.write_file(target(AGENT_WORKSPACE_PATHS.knowledge), knowledge.text));
    if (items)
      tasks.push(
        write_jsonl_file(
          native_fs,
          target(AGENT_WORKSPACE_PATHS.items),
          items,
          project_agent_workspace_item,
        ),
      );
    if (prompts)
      tasks.push(
        write_json_file(
          native_fs,
          target(AGENT_WORKSPACE_PATHS.prompts),
          Object.fromEntries(
            PROMPT_KINDS.map((kind) => [kind, project_agent_workspace_prompt(kind, prompts[kind])]),
          ),
        ),
      );
    if (warning_result)
      tasks.push(
        write_jsonl_file(
          native_fs,
          target(AGENT_WORKSPACE_PATHS.warnings),
          warning_result.data.items,
          project_agent_workspace_warning,
        ),
      );
    if (quality) {
      for (const kind of QUALITY_RULE_KINDS)
        tasks.push(
          write_jsonl_file<QualityRuleEntry>(
            native_fs,
            target(AGENT_WORKSPACE_QUALITY_ENTRY_PATHS[kind]),
            quality[kind].entries,
            (entry, index) => project_agent_workspace_quality_entry(kind, entry, index),
          ),
        );
    }
    if (!reset_changes) {
      for (const { sections, relative } of AGENT_WORKSPACE_CHANGE_DIRECTORIES) {
        if (sections.some((section) => (section === "items" ? refresh_items : changed(section))))
          tasks.push(
            native_fs.remove_async(target(relative), {
              recursive: true,
              force: true,
            }),
          );
      }
    }
    // 先等全部写入结束，迟到的写入才不会在清理后重新生成半份快照。
    const failure = (await Promise.allSettled(tasks)).find(
      (result) => result.status === "rejected",
    );
    if (failure) {
      await this.clear_snapshot();
      throw failure.reason;
    }
    const next = { revisions, meta };
    this.active = next;
    if (!this.is_fresh(next))
      throw workspace_validation_error("agent_workspace_snapshot_project_changed");
    return next;
  }

  /** 每次运行补齐可由脚本删除的父目录。清理只负责删除，无需提前重建。 */
  public async ensure_change_directories(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const root = this.options.get_root_path();
    await Promise.all(
      AGENT_WORKSPACE_CHANGE_DIRECTORIES.map(({ relative }) =>
        this.options.nativeFs.make_dir_async(path.join(root, relative)),
      ),
    );
  }

  /** 同修订只重试失败的资产，成功命中无需重新读取文件列表或写问题记录。 */
  public async ensure_sources(snapshot: ActiveAgentWorkspace, signal: AbortSignal): Promise<void> {
    const root_path = this.options.get_root_path();
    const native_fs = this.options.nativeFs;
    const filesRevision = snapshot.revisions.files ?? 0;
    const cache = this.source_cache?.filesRevision === filesRevision ? this.source_cache : null;
    const pending = cache?.pending ?? snapshot.meta.files;
    if (cache && !pending.length) return;
    // 首次发布可能在写问题记录前中断，重试前清掉未登记的原稿。
    if (!cache) await this.clear_sources();
    const attempted = await write_agent_workspace_sources({
      nativeFs: native_fs,
      sourceRoot: path.join(root_path, "sources"),
      signal,
      files: pending,
      readAsset: (file_path) =>
        this.options.database.read_asset_content(this.options.projectPath, file_path),
      report: (asset, { error, ...diagnostic }) =>
        this.options.get_log().warning("Agent 原稿准备未完成。", {
          source: "agent_workspace",
          error, // 日志摘要从顶层异常读取诊断。
          context: { asset, ...diagnostic },
        }),
    });
    // 记录发布成功后才替换缓存，发布失败时仍保留原有重试范围。
    const assets = new Map(cache?.assets);
    for (const result of attempted) {
      if (result.issues.length || result.retry) assets.set(result.file_path, result);
      else assets.delete(result.file_path);
    }
    native_fs.write_file_atomic(
      path.join(root_path, AGENT_WORKSPACE_PATHS.sourceIssues),
      [...assets.values()]
        .flatMap((result) => result.issues)
        .sort(
          (left, right) =>
            left.asset_path.localeCompare(right.asset_path) ||
            (left.member_path ?? "").localeCompare(right.member_path ?? "") ||
            left.stage.localeCompare(right.stage),
        )
        .map((issue) => JsonTool.stringifyStrict(issue) + "\n")
        .join(""),
    );
    this.source_cache = {
      filesRevision,
      assets,
      pending: pending.filter((file) => assets.get(file.file_path)?.retry),
    };
  }

  /** 清空已提交或已失效的变更清单目录，保留未变数据集快照供下次增量复用。 */
  public async clear_changes(): Promise<void> {
    this.options.invalidate("snapshot");
    try {
      await this.options.nativeFs.remove_async(path.join(this.options.get_root_path(), "changes"), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      this.active = null; // 清单可能只清了一部分，下次执行前必须重新清空，原稿仍可复用。
      throw error;
    }
  }

  /** 原稿与问题记录共用生命周期，工程身份或文件修订变化时一起失效。 */
  public async clear_sources(): Promise<void> {
    this.options.invalidate("sources");
    this.source_cache = null;
    const root_path = this.options.get_root_path();
    const native_fs = this.options.nativeFs;
    await Promise.all([
      native_fs.remove_async(path.join(root_path, "sources"), {
        recursive: true,
        force: true,
      }),
      native_fs.remove_async(path.join(root_path, AGENT_WORKSPACE_PATHS.sourceIssues), {
        force: true,
      }),
    ]);
  }

  /** 清除全部数据快照与工作变更，保留独立生命周期的 sources、work 与 uploads。 */
  public async clear_snapshot(): Promise<void> {
    this.options.invalidate("snapshot");
    this.active = null;
    const root_path = this.options.get_root_path();
    const native_fs = this.options.nativeFs;
    await Promise.all(
      AGENT_WORKSPACE_SNAPSHOT_TARGETS.map((relative_path) =>
        native_fs.remove_async(path.join(root_path, relative_path), {
          recursive: true,
          force: true,
        }),
      ),
    );
  }
}

/** JSON 固定使用严格序列化、两空格缩进和结尾换行。 */
async function write_json_file(
  native_fs: NativeFs,
  file_path: string,
  value: JsonRecord,
): Promise<void> {
  await native_fs.write_file(file_path, `${JsonTool.stringifyStrict(value, { indent: 2 })}\n`);
}

/** 惰性投影并按块写出 JSONL，空集合也保留固定文件。 */
async function write_jsonl_file<T>(
  native_fs: NativeFs,
  file_path: string,
  values: Iterable<T>,
  project: (value: T, index: number) => JsonRecord,
): Promise<void> {
  // 按下游写入速度投影，避免为整份快照再分配一份数组。
  function* chunks() {
    let buffer = "";
    let index = 0;
    for (const value of values) {
      buffer += JsonTool.stringifyStrict(project(value, index++)) + "\n";
      if (buffer.length >= JSONL_CHUNK_CHARS) {
        yield buffer;
        buffer = "";
      }
    }
    if (buffer) yield buffer;
  }
  await pipeline(chunks(), native_fs.create_write_stream(file_path));
}

/** 工作区快照校验统一返回下一步恢复动作。 */
export function workspace_validation_error(reason: string): AppErrors.AppError {
  return new AppErrors.AppError("request.validation_failed", {
    public_details: { action: "workspace_run" },
    diagnostic_context: { reason },
  });
}
