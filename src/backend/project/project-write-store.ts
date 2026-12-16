import type { KnowledgeFile } from "../../shared/project-knowledge";
import {
  project_knowledge_fingerprint,
  project_knowledge_text_too_large,
  record_source_paths,
  type KnowledgeSourceRecord,
} from "./project-knowledge";
import { resolve_project_file_layout, type ProjectFileUpdate } from "./project-file-layout";
import type { QualityStatisticsTextChangeScope } from "../../shared/project-event";
import { assert_source_file_paths } from "../../shared/project/project-asset-paths";
import {
  ProjectDatabase,
  type ProjectDatabaseWrite,
  type ProjectDatabaseAccess,
} from "../database/database-operations";
import {
  build_project_item_public_record,
  PROJECT_ITEM_WRITE_SCHEMA,
  type Item,
  type ProjectItemPublicRecord,
} from "../../domain/item";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { type JsonRecord, type JsonValue, type MutableJsonRecord } from "../../domain/json";

import type {
  ProjectDataSection,
  ProjectDataSectionRevisions,
  ProjectWriteResult,
} from "../../shared/project-event";
import * as AppErrors from "../../shared/error";
import { apply_project_item_field_patch } from "../../shared/project/project-item-update";
import { create_quality_rule_entry_id } from "../../shared/quality/quality-rule-entry";
import {
  build_section_revisions_from_meta,
  get_section_revision,
  ProjectDataReader,
  read_quality_rule_state,
  read_translation_prompt_enabled,
} from "./project-data-reader";
import type { ProjectChangePublisher } from "./project-write-event-adapter";
import type { ProjectExpectedSectionRevisions } from "./project-write-request";
import type { ProjectItemWriteChange, TranslationItemPatch } from "./project-write-request";
import {
  resolve_project_prompt_storage,
  resolve_project_quality_rule_storage,
  type ProjectTaskInput,
} from "./project-task-input";
import {
  build_project_committed_change,
  type ProjectCommittedChange,
  type ProjectCommittedChangeHandler,
} from "./project-committed-change";
import {
  resolve_agent_workspace_writes,
  workspace_quality_kinds,
  type AgentWorkspaceIntentBatch,
  type AgentWorkspaceRejectedChange,
  type AgentWorkspaceAppliedSummary,
} from "./agent-workspace-write";
import type { PromptKind } from "../../domain/prompt";
import { QualityRule, QUALITY_RULE_KINDS, type QualityRuleKind } from "../../domain/quality";

type RevisionBackedSection = "knowledge" | "project" | "files" | "items" | "proofreading";
const PROJECT_ITEM_WRITE_VALIDATOR = Compile(Type.Array(PROJECT_ITEM_WRITE_SCHEMA)); // 全量写入复用编译结果，校验完成后再替换事实。
type ProjectWriteRevisionContext = {
  database: ProjectDatabaseAccess;
  meta: JsonRecord;
  pendingMeta: MutableJsonRecord;
  sections: ProjectDataSection[];
};

/**
 * ProjectAssetWrite 表示工作台结构性写入中的 asset 操作。
 */
export type ProjectAssetWrite =
  | {
      kind: "add";
      path: string;
      content: Uint8Array;
      fileType: string;
      sortOrder: number;
    }
  | {
      kind: "update";
      path: string;
      content: Uint8Array;
      fileType: string;
    };

/** 单次项目事实提交的静态边界与事务内准备函数。 */
type RuntimeCommitRequest = {
  projectPath: string; // 目标 .lg 项目
  expectedSectionRevisions?: ProjectExpectedSectionRevisions; // 快照派生写入的乐观锁
  requireExpectedSectionRevisions: boolean; // 快照派生写入校验 revision，当前事实命令只读取事务内快照
  revisionSections: ProjectDataSection[]; // 参与 revision 校验或推进的候选 section
  source: string; // 公开事件来源
  updatedSections: ProjectDataSection[]; // 静态已知的变化 section
  prepare: (context: ProjectWriteRevisionContext) => RuntimePreparedChange; // 事务内生成实际写入
};

/** 事务内依据当前事实生成的数据库写入和实际事件载荷。 */
type RuntimePreparedChange = {
  itemRecords?: ProjectItemPublicRecord[]; // 全量替换复用已校验输入及数据库分配的主键。
  writes: ProjectDatabaseWrite[]; // 事务内按序执行的数据库操作
  updatedSections?: ProjectDataSection[]; // 事务内确定的实际变化 section
  itemChanges?: readonly ProjectItemWriteChange[]; // 保留前后事实，事务提交时统一确定行 ID 与统计影响。
};

/** 控制公开通知，并把同一提交快照交给任务回执。 */
type RuntimeCommitOptions = {
  onCommitted?: (change: ProjectCommittedChange) => void; // 回执复用事务内修订，避免回读跨越其它事务。
};

/**
 * ProjectWriteSectionAck 是任务 artifact 写入后回传给 engine 的 revision 确认。
 */
export type ProjectWriteSectionAck = {
  changed_item_ids: number[];
  section_revisions: MutableJsonRecord;
};

/** Agent 预演与事务重算共用的领域结果。 */
type AgentWorkspaceWriteOutcome = ReturnType<typeof resolve_agent_workspace_writes>;

/**
 * loaded project 运行态事实的唯一语义写入口。
 */
export class ProjectWriteStore {
  private readonly database: ProjectDatabase; // workflow 是项目事实的物理写入边界

  private readonly apply_committed_change: ProjectCommittedChangeHandler; // 提交后先维护内部 cache 事实

  private readonly project_change_publisher: ProjectChangePublisher | null; // 缓存同步成功后再生成公开变更

  /**
   * 注入唯一数据库写入口、提交结果缓存同步器和可选公开变更发布器。
   */
  public constructor(
    database: ProjectDatabase,
    apply_committed_change: ProjectCommittedChangeHandler,
    project_change_publisher: ProjectChangePublisher | null,
  ) {
    this.database = database;
    this.apply_committed_change = apply_committed_change;
    this.project_change_publisher = project_change_publisher;
  }

  /**
   * 普通翻译 artifact 只按 item_id 局部更新译文字段。
   */
  public async apply_translation_item_patches(request: {
    projectPath: string;
    items: TranslationItemPatch[];
  }): Promise<ProjectWriteSectionAck> {
    return await this.apply_task_item_patches({
      projectPath: request.projectPath,
      items: request.items,
      source: "translation_batch_update",
      updatedSections: ["items"],
    });
  }

  /**
   * 重翻 artifact 同步推进 proofreading revision，并返回剩余行级任务范围。
   */
  public async apply_retranslation_item_patches(request: {
    projectPath: string;
    items: TranslationItemPatch[];
  }): Promise<ProjectWriteSectionAck> {
    return await this.apply_task_item_patches({
      projectPath: request.projectPath,
      items: request.items,
      source: "retranslate_items",
      updatedSections: ["items", "proofreading"],
    });
  }

  /** 在同一事务内读取、校验并提交人工指定的条目。 */
  public async apply_project_item_changes(request: {
    projectPath: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    source: string;
    itemIds: number[];
    prepareChanges: (
      items: ReadonlyMap<number, ProjectItemPublicRecord>,
    ) => ProjectItemWriteChange[];
  }): Promise<ProjectWriteResult> {
    if (request.itemIds.length === 0) {
      return this.empty_project_write_result();
    }
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      expectedSectionRevisions: request.expectedSectionRevisions,
      requireExpectedSectionRevisions: true,
      revisionSections: ["items", "proofreading"],
      source: request.source,
      updatedSections: ["items", "proofreading"],
      prepare: (revision_context) => {
        const items = new ProjectDataReader(revision_context.database).build_item_records_by_ids(
          request.projectPath,
          request.itemIds,
        );
        const actual_changes = request.prepareChanges(
          new Map(items.map((item) => [item.item_id, item])),
        );
        if (actual_changes.length === 0) return { writes: [], updatedSections: [] };
        const writes: ProjectDatabaseWrite[] = [
          (database) => database.patch_item_translation_fields(request.projectPath, actual_changes),
        ];
        this.stage_section_revisions(revision_context);
        return {
          writes,
          updatedSections: ["items", "proofreading"],
          itemChanges: actual_changes,
        };
      },
    });
  }

  /**
   * 集中全量替换工程条目与派生 meta。当前事实命令须显式关闭 revision guard。
   */
  public async replace_project_items(
    request: {
      projectPath: string;
      revisionSections: ProjectDataSection[];
      source: string;
      updatedSections: ProjectDataSection[];
      items?: Item[];
      meta?: MutableJsonRecord;
    } & (
      | {
          requireExpectedSectionRevisions: false;
          expectedSectionRevisions?: undefined;
        }
      | {
          requireExpectedSectionRevisions?: true;
          expectedSectionRevisions: ProjectExpectedSectionRevisions;
        }
    ),
  ): Promise<ProjectWriteResult> {
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      ...(request.expectedSectionRevisions === undefined
        ? {}
        : { expectedSectionRevisions: request.expectedSectionRevisions }),
      requireExpectedSectionRevisions: request.requireExpectedSectionRevisions ?? true,
      revisionSections: request.revisionSections,
      source: request.source,
      updatedSections: request.updatedSections,
      prepare: (revision_context) => {
        const item_records: ProjectItemPublicRecord[] = [];
        const sections = new Set(request.updatedSections);
        if (request.items !== undefined) sections.add("items");
        else sections.delete("items");
        const updated_sections = [...sections];
        const writes: ProjectDatabaseWrite[] = [];
        if (request.items !== undefined) {
          const items = request.items;
          // 全部条目通过完整结构校验后才替换，事务继续保护事实与修订的一致性。
          if (!PROJECT_ITEM_WRITE_VALIDATOR.Check(items)) {
            throw new AppErrors.AppError("request.validation_failed", {
              diagnostic_context: {
                reason: "invalid_project_items",
                errors: PROJECT_ITEM_WRITE_VALIDATOR.Errors(items),
              },
            });
          }
          writes.push((database) => {
            const ids = database.set_items(request.projectPath, items);
            for (const [index, item] of items.entries()) {
              item_records.push(build_project_item_public_record({ ...item, id: ids[index]! }));
            }
            item_records.sort((left, right) => left.item_id - right.item_id); // 与数据库按主键读取的顺序一致。
          });
        }
        if (request.meta !== undefined && Object.keys(request.meta).length > 0) {
          Object.assign(revision_context.pendingMeta, request.meta);
        }
        this.stage_section_revisions({
          ...revision_context,
          sections: updated_sections,
        });
        return {
          writes,
          updatedSections: updated_sections,
          ...(request.items === undefined ? {} : { itemRecords: item_records }),
        };
      },
    });
  }

  /** 资产结构、条目归属、工程知识、计数与修订同事务提交，缓存据此同步完整快照。 */
  public async apply_file_changes(request: {
    projectPath: string;
    source: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    revisionSections: ProjectDataSection[];
    sourceRecord?: KnowledgeSourceRecord;
    knowledgeUpdate?: KnowledgeFile; // 文件批次同事务附带的免审批工程知识更新。
    creates: readonly (Extract<ProjectAssetWrite, { kind: "add" }> & { items: JsonRecord[] })[];
    replacements?: readonly (Extract<ProjectAssetWrite, { kind: "update" }> & {
      items: JsonRecord[];
    })[];
    updates: readonly ProjectFileUpdate[];
    deletes: readonly string[];
  }): Promise<{
    write: ProjectWriteResult;
    sectionRevisions: ProjectDataSectionRevisions;
    itemIdsByFile: ReadonlyMap<string, readonly number[]>;
    knowledgeUpdated: boolean; // 显式附带的工程知识内容是否实际发生变化。
  }> {
    let sectionRevisions: ProjectDataSectionRevisions = {};
    let knowledgeUpdated = false;
    const itemIdsByFile = new Map<string, number[]>(); // 与各文件输入条目同序，只在事务成功后返回。
    const project = request.projectPath;
    const imports = [...request.creates, ...(request.replacements ?? [])];
    const removed_paths = [
      ...request.deletes,
      ...(request.replacements ?? []).map((file) => file.path),
    ];
    const write = await this.commit_runtime_change(
      {
        ...request,
        requireExpectedSectionRevisions: true,
        updatedSections: ["files"],
        prepare: (context) => {
          const current = context.database.get_all_asset_records(project);
          const layout = resolve_project_file_layout(current, request.deletes, request.updates);
          // 布局已验证删除与改名后的占用。导入可能新增路径或改变已有资产的输出位置。
          if (imports.length) {
            const replacement_types = new Map(
              request.replacements?.map((file) => [file.path, file.fileType]),
            );
            assert_source_file_paths([
              ...layout.map((file) => ({
                ...file,
                file_type: replacement_types.get(file.path) ?? file.file_type,
              })),
              ...request.creates.map((file) => ({ path: file.path, file_type: file.fileType })),
            ]);
          }
          const renamed = layout.filter((file) => file.path !== file.previous_path);
          const sections: ProjectDataSection[] = ["files"];
          if (removed_paths.length || renamed.length || imports.length) sections.push("items");
          // 先应用显式正文，再补记缺失的来源路径，两者只推进一次知识修订。
          const { sourceRecord, knowledgeUpdate } = request;
          const stored =
            knowledgeUpdate || sourceRecord?.paths.length
              ? context.database.read_knowledge(project)
              : null;
          if (knowledgeUpdate)
            this.check_knowledge_update(stored, knowledgeUpdate.fp, knowledgeUpdate.text);
          const next = knowledgeUpdate?.text ?? stored;
          const recorded = sourceRecord?.paths.length
            ? record_source_paths(next, sourceRecord)
            : null;
          const knowledge = recorded ?? next;
          const knowledge_writes = this.build_knowledge_writes(
            project,
            knowledge === stored ? null : knowledge,
          );
          knowledgeUpdated = next !== stored && knowledge_writes.length > 0;
          if (knowledge_writes.length) sections.push("knowledge");
          this.stage_section_revisions({ ...context, sections });
          const writes: ProjectDatabaseWrite[] = [
            ...knowledge_writes,
            ...request.deletes.map(
              (target): ProjectDatabaseWrite =>
                (db) =>
                  db.delete_asset(project, target),
            ),
            ...renamed.map(
              (file): ProjectDatabaseWrite =>
                (db) =>
                  db.rename_asset(project, file.previous_path, file.path),
            ),
          ];
          for (const file of imports) {
            if (!PROJECT_ITEM_WRITE_VALIDATOR.Check(file.items))
              throw new AppErrors.AppError("request.validation_failed");
            if (file.kind === "update")
              writes.push((db) => db.delete_asset_items(project, file.path));
            writes.push(this.build_asset_write(project, file), (db) => {
              itemIdsByFile.set(file.path, db.insert_items(project, file.items));
            });
          }
          if (
            request.creates.length ||
            request.deletes.length ||
            request.updates.some((update) => update.sort !== undefined)
          )
            writes.push((db) =>
              db.update_asset_sort_orders(
                project,
                [...layout, ...request.creates].map((file) => file.path),
              ),
            );
          return { writes, updatedSections: sections };
        },
      },
      {
        onCommitted: (change) => {
          sectionRevisions = change.sectionRevisions;
        },
      },
    );
    return { write, sectionRevisions, itemIdsByFile, knowledgeUpdated };
  }

  /**
   * 文件排序只触碰 asset sort_order 和 files revision。
   */
  public async reorder_project_files(request: {
    projectPath: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    orderedPaths: string[];
  }): Promise<ProjectWriteResult> {
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      expectedSectionRevisions: request.expectedSectionRevisions,
      requireExpectedSectionRevisions: true,
      revisionSections: ["files"],
      source: "project_reorder_files",
      updatedSections: ["files"],
      prepare: (revision_context) => {
        this.stage_section_revisions(revision_context);
        return {
          writes: [
            (database) =>
              database.update_asset_sort_orders(request.projectPath, request.orderedPaths),
          ],
        };
      },
    });
  }

  /**
   * 只写项目设置 meta 时推进 project 修订，提交后同步缓存并发布公开变更。
   */
  public async apply_project_settings_meta(request: {
    projectPath: string;
    source: string;
    meta: MutableJsonRecord;
  }): Promise<ProjectWriteResult> {
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      requireExpectedSectionRevisions: false,
      revisionSections: ["project"],
      source: request.source,
      updatedSections: ["project"],
      prepare: (context) => {
        Object.assign(context.pendingMeta, request.meta);
        this.stage_section_revisions(context);
        return { writes: [] };
      },
    });
  }

  /**
   * 质量规则条目和 meta 统一走 quality 运行态写入口。
   */
  public async save_quality_rules(request: {
    projectPath: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    source: string;
    rule?:
      | {
          databaseType: string;
          entries: JsonRecord[];
        }
      | undefined;
    metaEntries?: MutableJsonRecord;
    revisionKey: string;
  }): Promise<ProjectWriteResult> {
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      expectedSectionRevisions: request.expectedSectionRevisions,
      requireExpectedSectionRevisions: true,
      revisionSections: ["quality"],
      source: request.source,
      updatedSections: ["quality"],
      prepare: (revision_context) => {
        const writes: ProjectDatabaseWrite[] = [];
        if (request.rule !== undefined) {
          const rule = request.rule;
          writes.push((database) =>
            database.set_rules(
              request.projectPath,
              rule.databaseType,
              rule.entries as unknown as JsonValue[],
            ),
          );
        }
        for (const [key, value] of Object.entries(request.metaEntries ?? {})) {
          revision_context.pendingMeta[key] = value as unknown as JsonValue;
        }
        revision_context.pendingMeta[request.revisionKey] =
          get_section_revision(revision_context.meta, "quality") + 1;
        return { writes };
      },
    });
  }

  /**
   * 工程提示词写入由 prompts section 独立提交。
   */
  public async save_prompt(request: {
    projectPath: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    promptRuleType: string;
    text: string | null;
    revisionKey: string;
    enabledMetaKey?: string;
    enabled?: boolean;
  }): Promise<ProjectWriteResult> {
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      expectedSectionRevisions: request.expectedSectionRevisions,
      requireExpectedSectionRevisions: true,
      revisionSections: ["prompts"],
      source: "quality_prompt_save",
      updatedSections: ["prompts"],
      prepare: (revision_context) => {
        revision_context.pendingMeta[request.revisionKey] =
          get_section_revision(revision_context.meta, "prompts") + 1;
        const writes: ProjectDatabaseWrite[] = [
          (database) =>
            database.set_rule_text(request.projectPath, request.promptRuleType, request.text),
        ];
        if (request.enabledMetaKey !== undefined && request.enabled !== undefined) {
          const enabled_meta_key = request.enabledMetaKey;
          const enabled = request.enabled;
          revision_context.pendingMeta[enabled_meta_key] = enabled;
        }
        return { writes };
      },
    });
  }

  /**
   * 一次性应用领域任务输入。物理规则类型、meta key 与 revision 都留在 project 内部。
   */
  public async apply_task_input(request: {
    projectPath: string;
    expectedSectionRevisions: ProjectExpectedSectionRevisions;
    input: ProjectTaskInput;
  }): Promise<ProjectWriteResult> {
    const updated_sections: ProjectDataSection[] = [];
    if (request.input.quality_rules.length > 0) {
      updated_sections.push("quality");
    }
    if (request.input.translation_prompt !== null) {
      updated_sections.push("prompts");
    }
    if (updated_sections.length === 0) {
      return this.empty_project_write_result();
    }
    return await this.commit_runtime_change({
      projectPath: request.projectPath,
      expectedSectionRevisions: request.expectedSectionRevisions,
      requireExpectedSectionRevisions: true,
      revisionSections: updated_sections,
      source: "project_task_input_apply",
      updatedSections: updated_sections,
      prepare: (revision_context) => {
        const writes: ProjectDatabaseWrite[] = [];
        const quality_revision = get_section_revision(revision_context.meta, "quality") + 1;
        for (const rule of request.input.quality_rules) {
          const storage = resolve_project_quality_rule_storage(rule.kind);
          writes.push((database) =>
            database.set_rules(
              request.projectPath,
              storage.database_type,
              rule.entries as unknown as JsonValue[],
            ),
          );
          const enabled_meta_key = storage.enabled_meta_key;
          if (enabled_meta_key !== null && rule.enabled !== null) {
            revision_context.pendingMeta[enabled_meta_key] = rule.enabled;
          }
          const mode_meta_key = storage.mode_meta_key;
          if (mode_meta_key !== null && rule.mode !== null) {
            revision_context.pendingMeta[mode_meta_key] = rule.mode;
          }
          revision_context.pendingMeta[storage.revision_meta_key] = quality_revision;
        }
        const prompt_revision = get_section_revision(revision_context.meta, "prompts") + 1;
        if (request.input.translation_prompt !== null) {
          const prompt = request.input.translation_prompt;
          const storage = resolve_project_prompt_storage();
          revision_context.pendingMeta[storage.enabled_meta_key] = prompt.enabled;
          revision_context.pendingMeta[storage.revision_meta_key] = prompt_revision;
          writes.push((database) =>
            database.set_rule_text(request.projectPath, storage.database_type, prompt.text),
          );
        }
        return { writes };
      },
    });
  }

  /** 管理页按指纹保存整篇正文，`null` 清除已保存的覆盖。 */
  public async save_knowledge(request: {
    projectPath: string;
    fp: string;
    text: string | null;
  }): Promise<ProjectWriteResult> {
    const { projectPath, fp, text } = request;
    return this.commit_runtime_change({
      projectPath,
      source: "project_knowledge",
      requireExpectedSectionRevisions: false,
      revisionSections: [],
      updatedSections: [],
      prepare: (context) => {
        const stored = context.database.read_knowledge(projectPath);
        this.check_knowledge_update(stored, fp, text);
        if (text === stored) return { writes: [], updatedSections: [] };
        const sections: ProjectDataSection[] = ["knowledge"];
        this.stage_section_revisions({ ...context, sections });
        return {
          writes: [(db) => db.set_knowledge(projectPath, text)],
          updatedSections: sections,
        };
      },
    });
  }

  /** 将已校验的正文交给当前事务执行，`null` 表示没有变化。 */
  private build_knowledge_writes(project: string, text: string | null): ProjectDatabaseWrite[] {
    return text === null ? [] : [(db) => db.set_knowledge(project, text)];
  }

  /** 审批和来源准备期间正文可能改变，文件批次与管理页都在写事务内核对指纹和容量。 */
  private check_knowledge_update(stored: string | null, fp: string, text: string | null): void {
    if (fp !== project_knowledge_fingerprint(stored))
      throw new AppErrors.AppError("data.revision_conflict", {
        public_details: { section: "knowledge" },
      });
    if (text !== null && project_knowledge_text_too_large(text))
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { reason: "knowledge_document_too_large" },
      });
  }

  /** 在单事务内按当前对象重算 Agent 意图，并只发布实际提交的 section。 */
  public async apply_agent_workspace_changes(request: {
    projectPath: string;
    source: "agent_workspace_apply";
    batch: AgentWorkspaceIntentBatch;
  }): Promise<{
    applied: AgentWorkspaceAppliedSummary;
    rejected: AgentWorkspaceRejectedChange[];
    previousRevisions: ProjectDataSectionRevisions;
    sectionRevisions: ProjectDataSectionRevisions;
  }> {
    let revisions: ProjectDataSectionRevisions = {};
    let actual: AgentWorkspaceWriteOutcome | null = null;
    let pre_commit_revisions: ProjectDataSectionRevisions = {};
    await this.commit_runtime_change(
      {
        projectPath: request.projectPath,
        requireExpectedSectionRevisions: false,
        revisionSections: [],
        source: request.source,
        updatedSections: [],
        prepare: (revision_context) => {
          // 部分成功也会推进修订，拒绝原因必须按写入前的事务快照判断。
          pre_commit_revisions = build_section_revisions_from_meta(revision_context.meta);
          const outcome = this.resolve_agent_workspace_changes(
            revision_context.database,
            revision_context.meta,
            request,
          );
          actual = outcome;
          const updated_sections = outcome.updatedSections;
          if (updated_sections.length === 0) return { writes: [], updatedSections: [] };
          return {
            writes: this.build_agent_workspace_writes(
              request.projectPath,
              revision_context,
              outcome,
            ),
            updatedSections: updated_sections,
            ...(outcome.itemChanges.length === 0
              ? {}
              : {
                  itemChanges: outcome.itemChanges,
                }),
          };
        },
      },
      {
        onCommitted: (change) => {
          revisions = change.sectionRevisions;
        },
      },
    );
    if (actual === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "agent_workspace_outcome_missing" },
      });
    }
    const outcome: AgentWorkspaceWriteOutcome = actual;
    return {
      applied: outcome.applied,
      rejected: outcome.rejected,
      previousRevisions: pre_commit_revisions,
      sectionRevisions: revisions,
    };
  }

  /** Agent resolver 在项目事务内读取目标对象，确保指纹校验与写入共享同一事实。 */
  private resolve_agent_workspace_changes(
    database: ProjectDatabaseAccess,
    meta: JsonRecord,
    request: {
      projectPath: string;
      batch: AgentWorkspaceIntentBatch;
    },
  ): AgentWorkspaceWriteOutcome {
    const items = new ProjectDataReader(database).build_item_records_by_ids(
      request.projectPath,
      request.batch.items.map((item) => item.item_id),
    );
    const quality = Object.fromEntries(
      workspace_quality_kinds(request.batch).map((kind) => {
        const storage = resolve_project_quality_rule_storage(kind);
        const entries = database.get_rules(request.projectPath, storage.database_type);
        return [kind, Array.isArray(entries) ? entries : []];
      }),
    );
    const prompt_kinds = [...new Set(request.batch.prompts.map((intent) => intent.kind))];
    const prompts = Object.fromEntries(
      prompt_kinds.map((kind) => {
        const storage = resolve_project_prompt_storage();
        return [kind, database.get_rule_text(request.projectPath, storage.database_type)];
      }),
    ) as Partial<Record<PromptKind, string | null>>;
    // 事务只重读状态，不为指纹校验加载整张规则表。
    const state = (kind: QualityRuleKind) =>
      read_quality_rule_state(meta, QualityRule.from_json(kind));
    const quality_rules = request.batch.quality_rules.length
      ? {
          glossary: state("glossary").enabled,
          text_preserve: state("text_preserve").mode,
          pre_replacement: state("pre_replacement").enabled,
          post_replacement: state("post_replacement").enabled,
          translation_prompt: read_translation_prompt_enabled(meta),
        }
      : null;
    return resolve_agent_workspace_writes({
      batch: request.batch,
      current: {
        items,
        quality,
        prompts,
        quality_rules,
        knowledge: request.batch.knowledge.length
          ? database.read_knowledge(request.projectPath)
          : null,
      },
      createQualityEntryId: create_quality_rule_entry_id,
    });
  }

  /** 将 Agent 的跨 section 实际结果编译为统一提交管线执行的数据库写集合。 */
  private build_agent_workspace_writes(
    project_path: string,
    revision_context: ProjectWriteRevisionContext,
    outcome: AgentWorkspaceWriteOutcome,
  ): ProjectDatabaseWrite[] {
    const updated_sections = outcome.updatedSections;
    const writes = this.build_knowledge_writes(project_path, outcome.knowledgeChange);
    if (outcome.itemChanges.length > 0) {
      writes.push((database) =>
        database.patch_item_translation_fields(project_path, outcome.itemChanges),
      );
    }
    const rules = outcome.applied.quality_rules;
    // 条目和开关同批修改时，同一种规则只推进一次修订。
    if (updated_sections.includes("quality")) {
      const revision = get_section_revision(revision_context.meta, "quality") + 1;
      for (const kind of QUALITY_RULE_KINDS) {
        const change = outcome.qualityChanges.find((entry) => entry.kind === kind);
        const value = rules?.[kind];
        if (!change && value === undefined) continue;
        const storage = resolve_project_quality_rule_storage(kind);
        if (change) {
          writes.push((database) =>
            database.set_rules(
              project_path,
              storage.database_type,
              change.entries as unknown as JsonValue[],
            ),
          );
        }
        if (value !== undefined) {
          const key = storage.mode_meta_key ?? storage.enabled_meta_key!;
          revision_context.pendingMeta[key] = value;
        }
        revision_context.pendingMeta[storage.revision_meta_key] = revision;
      }
    }
    if (updated_sections.includes("prompts")) {
      const storage = resolve_project_prompt_storage();
      for (const change of outcome.promptChanges) {
        writes.push((database) =>
          database.set_rule_text(project_path, storage.database_type, change.text),
        );
      }
      if (rules?.translation_prompt !== undefined)
        revision_context.pendingMeta[storage.enabled_meta_key] = rules.translation_prompt;
      revision_context.pendingMeta[storage.revision_meta_key] =
        get_section_revision(revision_context.meta, "prompts") + 1;
    }
    this.stage_section_revisions({
      ...revision_context,
      sections: updated_sections,
    });
    return writes;
  }

  /**
   * 提交真实变化的批次条目并推进受影响的修订。
   */
  private async apply_task_item_patches(request: {
    projectPath: string;
    items: TranslationItemPatch[];
    source: string;
    updatedSections: ProjectDataSection[];
  }): Promise<ProjectWriteSectionAck> {
    const patches = request.items;
    let changed_item_ids: number[] = [];
    let revisions: ProjectDataSectionRevisions = {};
    await this.commit_runtime_change(
      {
        projectPath: request.projectPath,
        requireExpectedSectionRevisions: false,
        revisionSections: request.updatedSections,
        source: request.source,
        updatedSections: request.updatedSections,
        prepare: (revision_context) => {
          // 非空集合在同一事务快照上校验目标并规划变更，空集合跳过条目查询。
          const actual_changes = this.build_item_patch_changes(
            revision_context.database,
            request.projectPath,
            patches,
          );
          changed_item_ids = actual_changes.map((change) => change.item_id);
          if (actual_changes.length === 0) return { writes: [], updatedSections: [] };
          this.stage_section_revisions(revision_context);
          return {
            writes: [
              (database) =>
                database.patch_item_translation_fields(request.projectPath, actual_changes),
            ],
            itemChanges: actual_changes,
          };
        },
      },
      {
        onCommitted: (change) => {
          revisions = change.sectionRevisions;
        },
      },
    );
    return {
      changed_item_ids,
      section_revisions: Object.fromEntries(
        request.updatedSections.map((section) => [section, revisions[section] ?? 0]),
      ),
    };
  }

  /**
   * 在同一事务内校验并提交。提交后的缓存、公开事件或 ack 读取失败统一标记 committed。
   */
  private async commit_runtime_change(
    request: RuntimeCommitRequest,
    options: RuntimeCommitOptions = {},
  ): Promise<ProjectWriteResult> {
    const committed = await this.database.transaction(request.projectPath, (writer) => {
      // guard、快照和写入必须共享同一个 BEGIN IMMEDIATE，不能给并发提交留下检查后窗口。
      const revision_context = request.requireExpectedSectionRevisions
        ? this.assert_expected_section_revisions(
            writer,
            request.projectPath,
            request.expectedSectionRevisions,
            request.revisionSections,
          )
        : {
            database: writer,
            meta: writer.get_all_meta(request.projectPath),
            pendingMeta: {},
            sections: request.revisionSections,
          };
      const prepared_change = request.prepare(revision_context);
      const updated_sections = prepared_change.updatedSections ?? request.updatedSections;
      for (const write of prepared_change.writes) write(writer);
      if (Object.keys(revision_context.pendingMeta).length > 0)
        writer.upsert_meta_entries(request.projectPath, revision_context.pendingMeta);
      return build_project_committed_change(
        writer,
        {
          projectPath: request.projectPath,
          source: request.source,
          updatedSections: updated_sections,
          qualityStatisticsScope: this.resolve_quality_statistics_scope(
            prepared_change.itemChanges ?? [],
          ),
          ...(prepared_change.itemChanges === undefined
            ? {}
            : {
                changedItemIds: prepared_change.itemChanges.map((change) => change.item_id),
              }),
        },
        { ...revision_context.meta, ...revision_context.pendingMeta },
        prepared_change.itemRecords,
      );
    });
    // 事务已经提交。后续任一步失败都必须携带能够读取到的最新 revision，禁止调用方重试。
    const committed_section_revisions = committed.sectionRevisions;
    try {
      options.onCommitted?.(committed);
      if (committed.updatedSections.length > 0) await this.apply_committed_change(committed);
      return this.publish_project_data_change(committed);
    } catch (cause) {
      throw new AppErrors.AppError("data.committed_sync_failed", {
        cause,
        public_details: {
          committed: true,
          section_revisions: committed_section_revisions as JsonValue,
          action: "reload_project",
        },
        diagnostic_context: {
          reason: "project_committed_change_sync_failed",
          source: request.source,
        },
      });
    }
  }

  /**
   * 无变化写入仍返回统一响应形状。
   */
  private empty_project_write_result(): ProjectWriteResult {
    return { accepted: true, changes: [] };
  }

  /**
   * 修改外部来源前先检查确认是否陈旧，复用正式提交的修订规则。
   */
  public async check_section_revisions(
    project_path: string,
    expected: ProjectExpectedSectionRevisions,
    sections: ProjectDataSection[],
  ): Promise<void> {
    await this.database.read(project_path, (reader) => {
      this.assert_expected_section_revisions(reader, project_path, expected, sections);
    });
  }

  /** 正式提交仍在事务内复核，外部来源准备不能替代提交校验。 */
  private assert_expected_section_revisions(
    database: ProjectDatabaseAccess,
    project_path: string,
    expected_section_revisions: ProjectExpectedSectionRevisions | undefined,
    sections: ProjectDataSection[],
  ): ProjectWriteRevisionContext {
    if (expected_section_revisions === undefined) {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const meta = database.get_all_meta(project_path);
    for (const section of sections) {
      if (!Object.hasOwn(expected_section_revisions, section)) {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { section },
        });
      }
      const current_revision = get_section_revision(meta, section);
      const expected_revision = expected_section_revisions[section] ?? 0;
      if (current_revision !== expected_revision) {
        throw new AppErrors.AppError("data.revision_conflict", {
          public_details: { current_revision, expected_revision, section },
        });
      }
    }
    return { database, meta, pendingMeta: {}, sections: [...sections] };
  }

  /**
   * 基于 guard 的同一 meta 快照推进 section revision。
   */
  private stage_section_revisions(
    context: ProjectWriteRevisionContext,
    sections = this.filter_revision_backed_sections(context.sections),
  ): void {
    for (const section of sections)
      context.pendingMeta[this.resolve_revision_meta_key(section)] =
        get_section_revision(context.meta, section) + 1;
  }

  /** 只推进具备独立 revision meta 的 section。 */
  private filter_revision_backed_sections(sections: ProjectDataSection[]): RevisionBackedSection[] {
    return sections.filter(
      (section): section is RevisionBackedSection =>
        section === "knowledge" ||
        section === "project" ||
        section === "files" ||
        section === "items" ||
        section === "proofreading",
    );
  }

  /** proofreading 与 runtime section 使用不同 meta key。 */
  private resolve_revision_meta_key(section: RevisionBackedSection): string {
    return section === "proofreading"
      ? "proofreading_revision.proofreading"
      : `project_runtime_revision.${section}`;
  }

  /**
   * 缓存同步完成后才生成公开变更响应。
   */
  private publish_project_data_change(request: ProjectCommittedChange): ProjectWriteResult {
    if (this.project_change_publisher === null || request.updatedSections.length === 0) {
      return this.empty_project_write_result();
    }
    const change_event = this.project_change_publisher(request);
    return change_event === null || change_event === undefined
      ? this.empty_project_write_result()
      : { accepted: true, changes: [change_event] };
  }

  /**
   * 将项目 asset 操作转换为数据库 workflow 操作。
   */
  private build_asset_write(project_path: string, write: ProjectAssetWrite): ProjectDatabaseWrite {
    if (write.kind === "add") {
      return (database) =>
        database.add_asset(
          project_path,
          write.path,
          write.content,
          write.fileType,
          write.sortOrder,
        );
    }
    return (database) =>
      database.update_asset(project_path, write.path, write.content, write.fileType);
  }

  /** 按事务内的条目事实计算差异，任一目标缺失时整批回滚。 */
  private build_item_patch_changes(
    database: ProjectDatabaseAccess,
    project_path: string,
    patches: readonly TranslationItemPatch[],
  ): ProjectItemWriteChange[] {
    const items = new ProjectDataReader(database).build_item_records_by_ids(
      project_path,
      patches.map((patch) => patch.item_id),
    );
    const current_by_id = new Map(items.map((item) => [item.item_id, item]));
    return patches.flatMap((item_patch) => {
      const current = current_by_id.get(item_patch.item_id);
      if (current === undefined) {
        throw new AppErrors.AppError("runtime.internal_invariant", {
          diagnostic_context: {
            reason: "translation_patch_item_not_found",
            item_id: item_patch.item_id,
          },
        });
      }
      const next = apply_project_item_field_patch(current, item_patch.patch);
      return next === null ? [] : [{ item_id: item_patch.item_id, current, next }];
    });
  }

  /** 状态和译名不参与质量文本统计，正文实际变化只影响译后规则。 */
  private resolve_quality_statistics_scope(
    changes: readonly ProjectItemWriteChange[],
  ): QualityStatisticsTextChangeScope {
    return changes.some(({ current, next }) => current.dst !== next.dst)
      ? "post_replacement"
      : "none";
  }
}
