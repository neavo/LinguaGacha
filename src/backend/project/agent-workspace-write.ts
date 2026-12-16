import {
  project_knowledge_fingerprint,
  project_knowledge_text_too_large,
} from "./project-knowledge";
import type { ProjectDataSection } from "../../shared/project-event";
import type { AppliedFiles } from "../../shared/project-file-changes";
import { insert_by_sort } from "./insert-by-sort";
import { agent_workspace_fingerprint } from "./agent-workspace-fingerprint";
import { isDeepStrictEqual } from "node:util";

import type { ProjectItemPublicRecord } from "../../domain/item";
import { read_json_string, type JsonRecord } from "../../domain/json";
import { PROMPT_KINDS, type PromptKind } from "../../domain/prompt";
import {
  QualityRule,
  QUALITY_RULE_KINDS,
  QUALITY_RULE_BUSINESS_SCHEMAS,
  type QualityRuleKind,
  type QualityRuleEntry,
  type TextPreserveMode,
} from "../../domain/quality";
import {
  collect_quality_rule_duplicate_groups,
  QualityRuleImportRuleTypeValue,
  type QualityRuleImportRuleType,
} from "../../shared/quality/quality-rule-import";
import { normalize_quality_rule_entries } from "../../shared/quality/quality-rule-entry";
import {
  apply_project_item_manual_update,
  type ProjectItemManualUpdate,
} from "../../shared/project/project-item-update";
import type { ProjectItemWriteChange } from "./project-write-request";

type AgentWorkspaceRejectionReason =
  | "invalid_change"
  | "fp_mismatch"
  | "target_missing"
  | "merge_conflict"
  | "dependency_conflict"
  | "source_failed";

export type AgentWorkspaceRejectedChange = JsonRecord & {
  scope: "knowledge" | "items" | "quality" | "prompts" | "quality_rules" | "files";
  op: "create" | "update" | "delete" | "replace";
  reason: AgentWorkspaceRejectionReason;
};

export type AgentWorkspaceItemUpdateIntent = Readonly<{
  line: number;
  item_id: number;
  fp: string;
  update: ProjectItemManualUpdate;
}>;

export type AgentWorkspaceKnowledgeUpdateIntent = Readonly<{
  line: number;
  fp: string;
  text: string;
}>;

export type AgentWorkspacePromptUpdateIntent = Readonly<{
  line: number;
  kind: PromptKind;
  fp: string;
  text: string | null;
}>;

export type AgentWorkspaceQualityRulesState = Readonly<{
  glossary: boolean;
  text_preserve: TextPreserveMode;
  pre_replacement: boolean;
  post_replacement: boolean;
  translation_prompt: boolean;
}>;

export type AgentWorkspaceQualityRulesPatch = Partial<AgentWorkspaceQualityRulesState>;

export type AgentWorkspaceQualityRulesUpdateIntent = Readonly<{
  line: number;
  fp: string;
  update: AgentWorkspaceQualityRulesPatch;
}>;

export type AgentWorkspaceQualityCreateIntent = Readonly<{
  line: number;
  kind: QualityRuleKind;
  fields: JsonRecord;
  sort: number;
}>;

export type AgentWorkspaceQualityUpdateIntent = Readonly<{
  line: number;
  kind: QualityRuleKind;
  id: string;
  fp: string;
  fields: JsonRecord;
  sort?: number;
}>;

export type AgentWorkspaceQualityDeleteIntent = Readonly<{
  line: number;
  kind: QualityRuleKind;
  id: string;
  fp: string;
}>;

export type AgentWorkspaceQualityIntents = Readonly<{
  creates: readonly AgentWorkspaceQualityCreateIntent[];
  updates: readonly AgentWorkspaceQualityUpdateIntent[];
  deletes: readonly AgentWorkspaceQualityDeleteIntent[];
}>;

export type AgentWorkspaceIntentBatch = Readonly<{
  knowledge: readonly AgentWorkspaceKnowledgeUpdateIntent[];
  items: readonly AgentWorkspaceItemUpdateIntent[];
  prompts: readonly AgentWorkspacePromptUpdateIntent[];
  quality_rules: readonly AgentWorkspaceQualityRulesUpdateIntent[];
  quality: Readonly<Record<QualityRuleKind, AgentWorkspaceQualityIntents>>;
}>;

export type AgentWorkspaceCurrentFacts = Readonly<{
  knowledge: string | null; // 已保存的知识正文，本批不涉及或尚未保存时为 null
  items: readonly ProjectItemPublicRecord[]; // 含目标条目及重复协调所需的同组成员。
  quality: Partial<Record<QualityRuleKind, readonly JsonRecord[]>>; // 本批涉及的质量规则
  prompts: Partial<Record<PromptKind, string | null>>; // 本批涉及的提示词覆盖
  quality_rules?: AgentWorkspaceQualityRulesState | null; // 本批涉及的质量规则与提示词启用状态
}>;

type AgentWorkspaceQualitySummary = Readonly<{
  created: number;
  updated: number;
  deleted: number;
}>;

export type AgentWorkspaceAppliedSummary = Readonly<{
  knowledge?: Readonly<{ updated: number }>;
  files?: AppliedFiles;
  items?: Readonly<{ updated: number }>;
  quality?: Partial<Record<QualityRuleKind, AgentWorkspaceQualitySummary>>;
  prompts?: Readonly<{ updated: PromptKind[] }>;
  quality_rules?: AgentWorkspaceQualityRulesPatch;
}>;

type AgentWorkspaceQualityWrite = Readonly<{
  kind: QualityRuleKind;
  entries: readonly JsonRecord[];
}>;

type AgentWorkspacePromptWrite = Readonly<{
  kind: PromptKind;
  text: string | null;
}>;

type AgentWorkspaceWriteResolution = Readonly<{
  updatedSections: ProjectDataSection[];
  knowledgeChange: string | null;
  itemChanges: ProjectItemWriteChange[];
  qualityChanges: AgentWorkspaceQualityWrite[];
  promptChanges: AgentWorkspacePromptWrite[];
  applied: AgentWorkspaceAppliedSummary;
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspaceIntentBatch;
}>;

const DUPLICATE_RULE_TYPE_BY_KIND = Object.freeze({
  glossary: QualityRuleImportRuleTypeValue.GLOSSARY,
  pre_replacement: QualityRuleImportRuleTypeValue.PRE_REPLACEMENT,
  post_replacement: QualityRuleImportRuleTypeValue.POST_REPLACEMENT,
  text_preserve: QualityRuleImportRuleTypeValue.TEXT_PRESERVE,
} satisfies Record<QualityRuleKind, QualityRuleImportRuleType>);

/** 已收窄的公共条目直接投影，工作区展示与写入共用同一指纹。 */
export function project_agent_workspace_item(item: ProjectItemPublicRecord) {
  const row = {
    item_id: item.item_id,
    src: item.src,
    dst: item.dst,
    name_src: item.name_src ?? "",
    name_dst: item.name_dst ?? "",
    file_path: item.file_path,
    row_number: item.row_number,
    status: item.status,
  };
  const fingerprint = [
    "item",
    row.item_id,
    row.src,
    row.dst,
    row.name_src,
    row.name_dst,
    row.file_path,
    row.row_number,
    row.status,
  ];
  return { ...row, fp: agent_workspace_fingerprint(fingerprint) };
}

type AgentWorkspaceQualityEntryProjection = JsonRecord & {
  id: string;
  fp: string;
  sort: number;
};

/** 把 quality entry 的内部身份与业务字段投影为带当前位置的工作区对象。 */
export function project_agent_workspace_quality_entry(
  kind: QualityRuleKind,
  entry: QualityRuleEntry,
  sort: number,
): AgentWorkspaceQualityEntryProjection {
  const fields: JsonRecord = entry;
  const business_fields: JsonRecord = Object.fromEntries(
    Object.keys(QUALITY_RULE_BUSINESS_SCHEMAS[kind].properties).flatMap((field) => {
      const value = fields[field];
      return value === undefined ? [] : [[field, value]];
    }),
  );
  return {
    id: entry.entry_id,
    ...business_fields,
    fp: quality_fingerprint(kind, entry),
    sort,
  };
}

/** prompt 指纹同时绑定 kind 与正文，避免不同提示词共享同一事实身份。 */
export function project_agent_workspace_prompt(kind: PromptKind, text: string | null) {
  return { fp: agent_workspace_fingerprint(["prompt", kind, text]), text };
}

/** 质量规则与提示词启用状态共用单一指纹，供 project_meta 投影与写入校验复用。 */
export function project_agent_workspace_quality_rules(state: AgentWorkspaceQualityRulesState) {
  return {
    fp: agent_workspace_fingerprint([
      "quality_rules",
      state.glossary,
      state.text_preserve,
      state.pre_replacement,
      state.post_replacement,
      state.translation_prompt,
    ]),
    ...state,
  };
}

/** 对当前对象事实重放整批意图，返回实际写入、拒绝与可提交候选。 */
export function resolve_agent_workspace_writes(args: {
  batch: AgentWorkspaceIntentBatch;
  current: AgentWorkspaceCurrentFacts;
  createQualityEntryId?: (entryIds: Set<string>) => string;
}): AgentWorkspaceWriteResolution {
  const knowledge = resolve_agent_workspace_knowledge(args.batch.knowledge, args.current.knowledge);
  const item_result = resolve_items(args.batch.items, args.current.items);
  const prompt_result = resolve_prompts(args.batch.prompts, args.current.prompts);
  const quality_rules_result = resolve_quality_rules(
    args.batch.quality_rules,
    args.current.quality_rules ?? null,
  );
  const quality_results = workspace_quality_kinds(args.batch).map((kind) =>
    resolve_quality_kind({
      kind,
      intents: args.batch.quality[kind],
      current: args.current.quality[kind] ?? [],
      ...(args.createQualityEntryId && { createEntryId: args.createQualityEntryId }),
    }),
  );
  const quality_changes = quality_results.flatMap((result) =>
    result.summary === null ? [] : [{ kind: result.kind, entries: result.entries }],
  );
  const quality_summary = Object.fromEntries(
    quality_results.flatMap((result) =>
      result.summary === null ? [] : [[result.kind, result.summary]],
    ),
  ) as Partial<Record<QualityRuleKind, AgentWorkspaceQualitySummary>>;
  const prompt_kinds = prompt_result.changes.map((change) => change.kind);
  // 一个状态指纹覆盖两个分区，只有实际变动的分区才推进修订并刷新缓存。
  const rules = quality_rules_result.change;
  const updatedSections: ProjectDataSection[] = [];
  if (knowledge.change !== null) updatedSections.push("knowledge");
  if (item_result.changes.length) updatedSections.push("items", "proofreading");
  if (quality_changes.length || QUALITY_RULE_KINDS.some((kind) => rules?.[kind] !== undefined))
    updatedSections.push("quality");
  if (prompt_kinds.length || rules?.translation_prompt !== undefined)
    updatedSections.push("prompts");
  return {
    updatedSections,
    knowledgeChange: knowledge.change,
    itemChanges: item_result.changes,
    qualityChanges: quality_changes,
    promptChanges: prompt_result.changes,
    applied: {
      ...(knowledge.change === null ? {} : { knowledge: { updated: 1 } }),
      ...(item_result.changes.length === 0
        ? {}
        : { items: { updated: item_result.changes.length } }),
      ...(quality_changes.length === 0 ? {} : { quality: quality_summary }),
      ...(prompt_kinds.length === 0 ? {} : { prompts: { updated: prompt_kinds } }),
      ...(rules ? { quality_rules: rules } : {}),
    },
    rejected: [
      ...knowledge.rejected,
      ...item_result.rejected,
      ...quality_results.flatMap((result) => result.rejected),
      ...prompt_result.rejected,
      ...quality_rules_result.rejected,
    ],
    candidates: {
      knowledge: knowledge.candidates,
      items: item_result.candidates,
      prompts: prompt_result.candidates,
      quality_rules: quality_rules_result.candidates,
      quality: {
        ...args.batch.quality,
        ...Object.fromEntries(quality_results.map((result) => [result.kind, result.candidates])),
      },
    },
  };
}

/** applied 只在至少一个领域存在真实变化时非空。 */
export function has_agent_workspace_applied_changes(
  summary: AgentWorkspaceAppliedSummary,
): boolean {
  return Object.keys(summary).length > 0;
}

/** status 完全由真实 applied 与 rejected 组合推导，调用方不能覆盖。 */
export function derive_agent_workspace_apply_status(
  applied: AgentWorkspaceAppliedSummary,
  rejected: readonly AgentWorkspaceRejectedChange[],
): "applied" | "partial" | "rejected" | "unchanged" {
  const has_applied = has_agent_workspace_applied_changes(applied);
  if (has_applied && rejected.length > 0) return "partial";
  if (has_applied) return "applied";
  return rejected.length > 0 ? "rejected" : "unchanged";
}

/** 缓存预演和数据库事务只读取本批涉及的质量规则。 */
export function workspace_quality_kinds(batch: AgentWorkspaceIntentBatch): QualityRuleKind[] {
  return QUALITY_RULE_KINDS.filter((kind) => {
    const { creates, updates, deletes: removed } = batch.quality[kind];
    return creates.length + updates.length + removed.length > 0;
  });
}

/** quality fp 绑定 kind、稳定身份与业务字段，排序由独立 sort 意图表达。 */
function quality_fingerprint(kind: QualityRuleKind, entry: QualityRuleEntry): string {
  const fields: Record<string, string | boolean> = entry;
  return agent_workspace_fingerprint([
    "quality",
    kind,
    entry.entry_id,
    ...Object.keys(QUALITY_RULE_BUSINESS_SCHEMAS[kind].properties).map(
      (field) => fields[field] ?? null,
    ),
  ]);
}

/** 同一 item 的互补字段可合并，异值字段与对象漂移按 item 整体拒绝。 */
function resolve_items(
  intents: readonly AgentWorkspaceItemUpdateIntent[],
  current_items: readonly ProjectItemPublicRecord[],
): {
  changes: ProjectItemWriteChange[];
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspaceItemUpdateIntent[];
} {
  const current_by_id = new Map(current_items.map((item) => [item.item_id, item]));
  const groups = group_by(intents, (intent) => intent.item_id);
  const changes: ProjectItemWriteChange[] = [];
  const rejected: AgentWorkspaceRejectedChange[] = [];
  const candidates: AgentWorkspaceItemUpdateIntent[] = [];
  for (const [item_id, group] of groups) {
    const current = current_by_id.get(item_id);
    if (current === undefined) {
      rejected.push(item_rejection(item_id, "target_missing"));
      continue;
    }
    const { fp: current_fp } = project_agent_workspace_item(current);
    if (group.some((intent) => intent.fp !== current_fp)) {
      rejected.push(item_rejection(item_id, "fp_mismatch"));
      continue;
    }
    const update = merge_fields(group.map((intent) => intent.update));
    if (update === null) {
      rejected.push(item_rejection(item_id, "merge_conflict"));
      continue;
    }
    const current_fields = {
      dst: current.dst,
      name_dst: current.name_dst,
      status: current.status,
    };
    const next = apply_project_item_manual_update(current_fields, update);
    if (next === null) continue;
    changes.push({
      item_id,
      current: current_fields,
      next,
    });
    candidates.push({
      line: Math.min(...group.map((intent) => intent.line)),
      item_id,
      fp: current_fp,
      update,
    });
  }
  return { changes, rejected, candidates };
}

/** 知识与提示词同样整篇替换，同批多行须基于同一指纹给出同一正文。 */
export function resolve_agent_workspace_knowledge(
  intents: readonly AgentWorkspaceKnowledgeUpdateIntent[],
  stored: string | null,
): {
  change: string | null;
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspaceKnowledgeUpdateIntent[];
} {
  const first = intents[0];
  if (first === undefined) return { change: null, rejected: [], candidates: [] };
  const line = Math.min(...intents.map((intent) => intent.line));
  const reject = (reason: AgentWorkspaceRejectionReason, message?: string) => ({
    change: null,
    rejected: [
      {
        scope: "knowledge" as const,
        op: "update" as const,
        line,
        reason,
        ...(message === undefined ? {} : { message }),
      },
    ],
    candidates: [],
  });
  const fp = project_knowledge_fingerprint(stored);
  if (intents.some((intent) => intent.fp !== fp)) return reject("fp_mismatch");
  if (intents.some((intent) => intent.text !== first.text)) return reject("merge_conflict");
  if (project_knowledge_text_too_large(first.text))
    return reject("invalid_change", "knowledge_document_too_large");
  if (first.text === stored) return { change: null, rejected: [], candidates: [] };
  return { change: first.text, rejected: [], candidates: [{ line, fp, text: first.text }] };
}

/** 同 kind prompt 的同值行去重，异值行按对象冲突处理。 */
function resolve_prompts(
  intents: readonly AgentWorkspacePromptUpdateIntent[],
  current: Partial<Record<PromptKind, string | null>>,
): {
  changes: AgentWorkspacePromptWrite[];
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspacePromptUpdateIntent[];
} {
  const groups = group_by(intents, (intent) => intent.kind);
  const changes: AgentWorkspacePromptWrite[] = [];
  const rejected: AgentWorkspaceRejectedChange[] = [];
  const candidates: AgentWorkspacePromptUpdateIntent[] = [];
  for (const kind of PROMPT_KINDS) {
    const group = groups.get(kind);
    if (group === undefined) continue;
    const text = current[kind];
    if (text === undefined) {
      rejected.push(prompt_rejection(kind, "target_missing"));
      continue;
    }
    const current_fp = project_agent_workspace_prompt(kind, text).fp;
    if (group.some((intent) => intent.fp !== current_fp)) {
      rejected.push(prompt_rejection(kind, "fp_mismatch"));
      continue;
    }
    const values = new Set(group.map((intent) => intent.text));
    if (values.size > 1) {
      rejected.push(prompt_rejection(kind, "merge_conflict"));
      continue;
    }
    const next = group[0]?.text;
    if (next === undefined || next === text) continue;
    changes.push({ kind, text: next });
    candidates.push({
      line: Math.min(...group.map((intent) => intent.line)),
      kind,
      fp: current_fp,
      text: next,
    });
  }
  return { changes, rejected, candidates };
}

/** 质量规则与提示词启用状态为单对象，互补字段可合并，异值字段或指纹失配整体拒绝。 */
function resolve_quality_rules(
  intents: readonly AgentWorkspaceQualityRulesUpdateIntent[],
  current: AgentWorkspaceQualityRulesState | null,
): {
  change: AgentWorkspaceQualityRulesPatch | null;
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspaceQualityRulesUpdateIntent[];
} {
  if (intents.length === 0) return { change: null, rejected: [], candidates: [] };
  const line = Math.min(...intents.map((intent) => intent.line));
  const reject = (reason: AgentWorkspaceRejectionReason) => ({
    change: null,
    rejected: [{ scope: "quality_rules" as const, op: "update" as const, line, reason }],
    candidates: [],
  });
  if (current === null) return reject("target_missing");
  const current_fp = project_agent_workspace_quality_rules(current).fp;
  if (intents.some((intent) => intent.fp !== current_fp)) return reject("fp_mismatch");
  const merged = merge_fields(intents.map((intent) => intent.update));
  if (merged === null) return reject("merge_conflict");
  // 审批和提交只携带实际变化的字段，显式关闭的 false 也要保留。
  const change = { ...merged };
  for (const key of [...QUALITY_RULE_KINDS, "translation_prompt"] as const) {
    if (change[key] === current[key]) delete change[key];
  }
  if (Object.keys(change).length === 0) return { change: null, rejected: [], candidates: [] };
  return {
    change,
    rejected: [],
    candidates: [{ line, fp: current_fp, update: change }],
  };
}

/** 一个 quality kind 内完成目标校验、依赖拒绝、排序重放与实际变化汇总。 */
function resolve_quality_kind(args: {
  kind: QualityRuleKind;
  intents: AgentWorkspaceQualityIntents;
  current: readonly JsonRecord[];
  createEntryId?: (entryIds: Set<string>) => string;
}): {
  kind: QualityRuleKind;
  entries: JsonRecord[];
  summary: AgentWorkspaceQualitySummary | null;
  rejected: AgentWorkspaceRejectedChange[];
  candidates: AgentWorkspaceQualityIntents;
} {
  const current = normalize_quality_rule_entries(QualityRule.from_json(args.kind), args.current);
  const current_by_id = new Map(current.map((entry) => [read_entry_id(entry), entry]));
  // 新建和未涉及的规则无需计算指纹。
  const target_ids = new Set(
    [...args.intents.updates, ...args.intents.deletes].map(({ id }) => id),
  );
  const current_fp = new Map(
    [...target_ids].flatMap((id) => {
      const entry = current_by_id.get(id);
      return entry ? [[id, quality_fingerprint(args.kind, entry)] as const] : [];
    }),
  );
  const rejected: AgentWorkspaceRejectedChange[] = [];
  const rejected_delete_ids = new Set<string>();
  const deletes = new Map<string, AgentWorkspaceQualityDeleteIntent>();
  for (const [id, group] of group_by(args.intents.deletes, (intent) => intent.id)) {
    const reason = existing_target_rejection(group, current_fp.get(id));
    if (reason !== null) {
      rejected.push(quality_rejection(args.kind, "delete", id, reason));
      rejected_delete_ids.add(id);
      continue;
    }
    const first = group[0];
    if (first !== undefined) deletes.set(id, first);
  }

  const updates = new Map<string, AgentWorkspaceQualityUpdateIntent>();
  for (const [id, group] of group_by(args.intents.updates, (intent) => intent.id)) {
    // 同一 entry 的 delete 优先会让 update 失去明确目标，必须显式拒绝而不能静默丢弃。
    if (deletes.has(id)) {
      rejected.push(quality_rejection(args.kind, "update", id, "merge_conflict"));
      continue;
    }
    const fingerprint = current_fp.get(id);
    const reason = existing_target_rejection(group, fingerprint);
    if (reason !== null) {
      rejected.push(quality_rejection(args.kind, "update", id, reason));
      continue;
    }
    const fields = merge_fields(group.map((intent) => intent.fields));
    const sorts = [
      ...new Set(group.flatMap((intent) => (intent.sort === undefined ? [] : [intent.sort]))),
    ];
    if (fields === null || sorts.length > 1) {
      rejected.push(quality_rejection(args.kind, "update", id, "merge_conflict"));
      continue;
    }
    const merged: AgentWorkspaceQualityUpdateIntent = {
      line: Math.min(...group.map((intent) => intent.line)),
      kind: args.kind,
      id,
      fp: fingerprint!,
      fields,
      ...(sorts[0] === undefined ? {} : { sort: sorts[0] }),
    };
    try {
      const entry = current_by_id.get(id);
      normalize_quality_rule_entries(QualityRule.from_json(args.kind), [{ ...entry, ...fields }]);
      updates.set(id, merged);
    } catch {
      rejected.push(quality_rejection(args.kind, "update", id, "invalid_change"));
    }
  }

  const entry_ids = new Set(current_by_id.keys());
  const creates = new Map<string, AgentWorkspaceQualityCreateIntent>(); // 预演身份贯穿排序和冲突判定。
  for (const intent of args.intents.creates) {
    const id = preview_entry_id(entry_ids, intent.line);
    try {
      normalize_quality_rule_entries(QualityRule.from_json(args.kind), [
        { entry_id: id, ...intent.fields },
      ]);
      creates.set(id, intent);
    } catch {
      rejected.push(quality_create_rejection(intent, "invalid_change"));
    }
  }

  const plan = { kind: args.kind, current, deletes, updates, creates };
  let final_entries = replay_quality(plan);
  const conflicts = expanded_duplicate_groups(args.kind, current, final_entries);
  if (conflicts.length) {
    // 删除冲突候选后只重排一次，同一条记录命中多组冲突也只拒绝一次。
    for (const { ids } of conflicts) {
      const reason = ids.some((id) => rejected_delete_ids.has(id))
        ? "dependency_conflict"
        : "invalid_change";
      for (const id of ids) {
        if (updates.delete(id)) rejected.push(quality_rejection(args.kind, "update", id, reason));
        const create = creates.get(id);
        if (create) {
          creates.delete(id);
          rejected.push(quality_create_rejection(create, reason));
        }
      }
    }
    final_entries = replay_quality(plan);
  }

  // 重放已完成排序和冲突筛选，只为实际接纳的新增项分配持久身份。
  if (args.createEntryId && creates.size) {
    const actual_ids = new Set(current_by_id.keys());
    for (const [index, entry] of final_entries.entries()) {
      if (creates.has(read_entry_id(entry)))
        final_entries[index] = { ...entry, entry_id: args.createEntryId(actual_ids) };
    }
  }

  // 候选和回执共用一次实际变化判断。只有显式排序才比较位置。
  const before_positions = new Map(current.map((entry, index) => [entry.entry_id, index]));
  const after_positions = new Map(
    final_entries.map((entry, index) => [read_entry_id(entry), index]),
  );
  const real_updates = [...updates.values()].filter((intent) => {
    const before = before_positions.get(intent.id)!;
    const after = after_positions.get(intent.id)!;
    return (
      !isDeepStrictEqual(current[before], final_entries[after]) ||
      (intent.sort !== undefined && before !== after)
    );
  });
  const summary = {
    created: creates.size,
    updated: real_updates.length,
    deleted: deletes.size,
  };
  const real_summary =
    summary.created === 0 && summary.updated === 0 && summary.deleted === 0 ? null : summary;
  return {
    kind: args.kind,
    entries: final_entries,
    summary: real_summary,
    rejected,
    candidates: {
      creates: [...creates.values()],
      updates: real_updates,
      deletes: [...deletes.values()],
    },
  };
}

/** 先保留未显式排序的当前顺序，再稳定插入 sort 意图并执行领域归一化。 */
function replay_quality(args: {
  kind: QualityRuleKind;
  current: JsonRecord[];
  deletes: ReadonlyMap<string, AgentWorkspaceQualityDeleteIntent>;
  updates: ReadonlyMap<string, AgentWorkspaceQualityUpdateIntent>;
  creates: ReadonlyMap<string, AgentWorkspaceQualityCreateIntent>;
}): JsonRecord[] {
  const entries: JsonRecord[] = [];
  const sortable: Array<{
    value: JsonRecord;
    sort: number;
    rank: 0 | 1; // 同一位置先插入更新，再插入新增。
    line: number;
  }> = [];
  // 一次遍历分出保留项与待插回项，排序更新无需再查原表。
  for (const entry of args.current) {
    const id = read_entry_id(entry);
    if (args.deletes.has(id)) continue;
    const update = args.updates.get(id);
    const value = update ? { ...entry, ...update.fields } : entry;
    if (update?.sort === undefined) entries.push(value);
    else sortable.push({ value, sort: update.sort, rank: 0, line: update.line });
  }
  for (const [id, intent] of args.creates) {
    sortable.push({
      value: { entry_id: id, ...intent.fields },
      sort: intent.sort,
      rank: 1,
      line: intent.line,
    });
  }
  insert_by_sort(entries, sortable);
  return normalize_quality_rule_entries(QualityRule.from_json(args.kind), entries);
}

/** 只返回新增或扩大的重复组，既有重复事实本身不阻塞无关修改。 */
function expanded_duplicate_groups(
  kind: QualityRuleKind,
  current: JsonRecord[],
  next: JsonRecord[],
): Array<{ key: string; ids: string[] }> {
  const rule_type = DUPLICATE_RULE_TYPE_BY_KIND[kind];
  const previous = new Map(
    collect_quality_rule_duplicate_groups({ rule_type, entries: current }).map((group) => [
      group.key,
      group.indexes.length,
    ]),
  );
  return collect_quality_rule_duplicate_groups({ rule_type, entries: next })
    .filter((group) => group.indexes.length > (previous.get(group.key) ?? 1))
    .map((group) => ({
      key: group.key,
      ids: group.indexes.map((index) => read_entry_id(next[index] ?? {})),
    }));
}

/** 同一目标的所有意图都必须命中当前对象及其指纹。 */
function existing_target_rejection(
  group: readonly { fp: string }[],
  fingerprint: string | undefined,
): "target_missing" | "fp_mismatch" | null {
  if (fingerprint === undefined) return "target_missing";
  return group.some((intent) => intent.fp !== fingerprint) ? "fp_mismatch" : null;
}

/** 合并互补字段。同字段出现不同值时，返回 `null` 表示对象冲突。 */
function merge_fields<T extends object>(values: readonly T[]): T | null {
  const merged: Record<string, unknown> = {};
  for (const value of values) {
    for (const [field, next] of Object.entries(value)) {
      if (Object.hasOwn(merged, field) && !isDeepStrictEqual(merged[field], next)) return null;
      merged[field] = next;
    }
  }
  return merged as T;
}

/** 按业务身份分组并保留首次出现及组内输入顺序。 */
function group_by<T, TKey>(values: readonly T[], key: (value: T) => TKey): Map<TKey, T[]> {
  const groups = new Map<TKey, T[]>();
  for (const value of values) {
    const value_key = key(value);
    const group = groups.get(value_key);
    if (group === undefined) groups.set(value_key, [value]);
    else group.push(value);
  }
  return groups;
}

/** 预演 ID 只需在当前 kind 内稳定且无冲突，事务提交时会替换为真实 ID。 */
function preview_entry_id(entry_ids: Set<string>, line: number): string {
  let suffix = 0;
  let id = `__agent_preview_${line.toString()}`;
  while (entry_ids.has(id)) {
    suffix += 1;
    id = `__agent_preview_${line.toString()}_${suffix.toString()}`;
  }
  entry_ids.add(id);
  return id;
}

/** 读取项目领域身份，工作区 id 的映射在投影入口完成。 */
function read_entry_id(entry: JsonRecord): string {
  return read_json_string(entry["entry_id"]);
}

/** 以条目身份生成对象级拒绝回执。 */
function item_rejection(
  id: number,
  reason: AgentWorkspaceRejectionReason,
): AgentWorkspaceRejectedChange {
  return { scope: "items", op: "update", id, reason };
}

/** 以提示词种类定位对象级拒绝。 */
function prompt_rejection(
  kind: PromptKind,
  reason: AgentWorkspaceRejectionReason,
): AgentWorkspaceRejectedChange {
  return { scope: "prompts", op: "update", kind, reason };
}

/** 保留规则类型、操作与身份，供调用方修复拒绝项。 */
function quality_rejection(
  kind: QualityRuleKind,
  op: "update" | "delete",
  id: string,
  reason: AgentWorkspaceRejectionReason,
): AgentWorkspaceRejectedChange {
  return { scope: "quality", kind, op, id, reason };
}

/** 新增规则以原文定位，缺少原文时使用变更行号。 */
function quality_create_rejection(
  intent: AgentWorkspaceQualityCreateIntent,
  reason: AgentWorkspaceRejectionReason,
): AgentWorkspaceRejectedChange {
  const src = intent.fields["src"];
  return {
    scope: "quality",
    kind: intent.kind,
    op: "create",
    ...(typeof src === "string" && src !== "" ? { src } : { line: intent.line }),
    reason,
  };
}
