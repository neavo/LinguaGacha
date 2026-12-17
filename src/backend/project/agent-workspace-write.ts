import {
  project_knowledge_fingerprint,
  project_knowledge_text_too_large,
} from "./project-knowledge";
import type { ProjectDataSection } from "../../shared/project-event";
import type { AppliedFiles } from "../../shared/project-file-changes";
import type { KnowledgeFile } from "../../shared/project-knowledge";
import { insert_by_sort } from "./insert-by-sort";
import { agent_workspace_fingerprint } from "./agent-workspace-fingerprint";
import { isDeepStrictEqual } from "node:util";

import type { ProjectItemPublicRecord } from "../../domain/item";
import type { JsonRecord } from "../../domain/json";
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
  quality_rule_pattern_key,
  QualityRuleImportRuleTypeValue,
  type QualityRuleImportRuleType,
} from "../../shared/quality/quality-rule-import";
import {
  create_quality_rule_entry_id,
  normalize_quality_rule_entries,
} from "../../shared/quality/quality-rule-entry";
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

/** 对当前对象事实重放整批意图，返回实际写入与拒绝结果。 */
export function resolve_agent_workspace_writes(args: {
  batch: AgentWorkspaceIntentBatch;
  current: AgentWorkspaceCurrentFacts;
}): AgentWorkspaceWriteResolution {
  const knowledge = resolve_agent_workspace_knowledge(args.batch.knowledge, args.current.knowledge);
  const item_result = resolve_items(args.batch.items, args.current.items);
  const prompt_result = resolve_prompts(args.batch.prompts, args.current.prompts);
  const quality_rules_result = resolve_quality_rules(
    args.batch.quality_rules,
    args.current.quality_rules ?? null,
  );
  const quality_changes: AgentWorkspaceQualityWrite[] = [];
  const quality_summary: Partial<Record<QualityRuleKind, AgentWorkspaceQualitySummary>> = {};
  const quality_rejected: AgentWorkspaceRejectedChange[] = [];
  for (const kind of workspace_quality_kinds(args.batch)) {
    const { entries, summary, rejected } = resolve_quality_kind({
      kind,
      intents: args.batch.quality[kind],
      current: args.current.quality[kind] ?? [],
    });
    for (const row of rejected) quality_rejected.push(row);
    if (summary === null) continue;
    quality_changes.push({ kind, entries });
    quality_summary[kind] = summary;
  }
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
    knowledgeChange: knowledge.change?.text ?? null,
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
      ...quality_rejected,
      ...prompt_result.rejected,
      ...quality_rules_result.rejected,
    ],
  };
}

/** 数据库事务只读取本批涉及的质量规则。 */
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
} {
  const current_by_id = new Map(current_items.map((item) => [item.item_id, item]));
  const groups = Map.groupBy(intents, (intent) => intent.item_id);
  const changes: ProjectItemWriteChange[] = [];
  const rejected: AgentWorkspaceRejectedChange[] = [];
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
  }
  return { changes, rejected };
}

/** 知识与提示词同样整篇替换，同批多行须基于同一指纹给出同一正文。 */
export function resolve_agent_workspace_knowledge(
  intents: readonly AgentWorkspaceKnowledgeUpdateIntent[],
  stored: string | null,
): {
  change: KnowledgeFile | null;
  rejected: AgentWorkspaceRejectedChange[];
} {
  const first = intents[0];
  if (first === undefined) return { change: null, rejected: [] };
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
  });
  const fp = project_knowledge_fingerprint(stored);
  if (intents.some((intent) => intent.fp !== fp)) return reject("fp_mismatch");
  if (intents.some((intent) => intent.text !== first.text)) return reject("merge_conflict");
  if (project_knowledge_text_too_large(first.text))
    return reject("invalid_change", "knowledge_document_too_large");
  if (first.text === stored) return { change: null, rejected: [] };
  return { change: { fp, text: first.text }, rejected: [] };
}

/** 同 kind prompt 的同值行去重，异值行按对象冲突处理。 */
function resolve_prompts(
  intents: readonly AgentWorkspacePromptUpdateIntent[],
  current: Partial<Record<PromptKind, string | null>>,
): {
  changes: AgentWorkspacePromptWrite[];
  rejected: AgentWorkspaceRejectedChange[];
} {
  const groups = Map.groupBy(intents, (intent) => intent.kind);
  const changes: AgentWorkspacePromptWrite[] = [];
  const rejected: AgentWorkspaceRejectedChange[] = [];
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
    const next = group[0]!.text;
    if (group.some((intent) => intent.text !== next)) {
      rejected.push(prompt_rejection(kind, "merge_conflict"));
      continue;
    }
    if (next === text) continue;
    changes.push({ kind, text: next });
  }
  return { changes, rejected };
}

/** 质量规则与提示词启用状态为单对象，互补字段可合并，异值字段或指纹失配整体拒绝。 */
function resolve_quality_rules(
  intents: readonly AgentWorkspaceQualityRulesUpdateIntent[],
  current: AgentWorkspaceQualityRulesState | null,
): {
  change: AgentWorkspaceQualityRulesPatch | null;
  rejected: AgentWorkspaceRejectedChange[];
} {
  if (intents.length === 0) return { change: null, rejected: [] };
  const line = Math.min(...intents.map((intent) => intent.line));
  const reject = (reason: AgentWorkspaceRejectionReason) => ({
    change: null,
    rejected: [{ scope: "quality_rules" as const, op: "update" as const, line, reason }],
  });
  if (current === null) return reject("target_missing");
  const current_fp = project_agent_workspace_quality_rules(current).fp;
  if (intents.some((intent) => intent.fp !== current_fp)) return reject("fp_mismatch");
  const change = merge_fields(intents.map((intent) => intent.update));
  if (change === null) return reject("merge_conflict");
  // 提交只携带实际变化的字段，显式关闭的 false 也要保留。
  for (const key of [...QUALITY_RULE_KINDS, "translation_prompt"] as const) {
    if (change[key] === current[key]) delete change[key];
  }
  if (Object.keys(change).length === 0) return { change: null, rejected: [] };
  return { change, rejected: [] };
}

/** 同类规则先合并意图并排除冲突，再对生效条目排序和计数。 */
function resolve_quality_kind(args: {
  kind: QualityRuleKind;
  intents: AgentWorkspaceQualityIntents;
  current: readonly JsonRecord[];
}): {
  entries: QualityRuleEntry[];
  summary: AgentWorkspaceQualitySummary | null;
  rejected: AgentWorkspaceRejectedChange[];
} {
  const rule = QualityRule.from_json(args.kind);
  const current = normalize_quality_rule_entries(rule, args.current);
  const current_by_id = new Map(current.map((entry) => [entry.entry_id, entry]));
  const rejected: AgentWorkspaceRejectedChange[] = [];
  const rejected_delete_ids = new Set<string>();
  const deletes = new Set<string>();
  for (const [id, group] of Map.groupBy(args.intents.deletes, (intent) => intent.id)) {
    const reason = existing_target_rejection(args.kind, group, current_by_id.get(id));
    if (reason !== null) {
      rejected.push(quality_rejection(args.kind, "delete", id, reason));
      rejected_delete_ids.add(id);
      continue;
    }
    deletes.add(id);
  }

  const updates = new Map<
    string,
    { entry: QualityRuleEntry; line: number; sort: number | undefined }
  >();
  for (const [id, group] of Map.groupBy(args.intents.updates, (intent) => intent.id)) {
    // 同一规则优先删除，更新仍需返回冲突原因。
    if (deletes.has(id)) {
      rejected.push(quality_rejection(args.kind, "update", id, "merge_conflict"));
      continue;
    }
    const reason = existing_target_rejection(args.kind, group, current_by_id.get(id));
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
    try {
      const [entry] = normalize_quality_rule_entries(rule, [
        { ...current_by_id.get(id), ...fields, entry_id: id },
      ]);
      updates.set(id, {
        entry: entry!,
        line: Math.min(...group.map((intent) => intent.line)),
        sort: sorts[0],
      });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      rejected.push(quality_rejection(args.kind, "update", id, "invalid_change"));
    }
  }

  const entry_ids = new Set(current_by_id.keys());
  // 直接分配本批唯一的规则身份。被拒绝的新增项只存在于内存中。
  const creates = new Map<
    string,
    { entry: QualityRuleEntry; intent: AgentWorkspaceQualityCreateIntent }
  >();
  for (const intent of args.intents.creates) {
    const id = create_quality_rule_entry_id(entry_ids);
    try {
      const [entry] = normalize_quality_rule_entries(rule, [{ ...intent.fields, entry_id: id }]);
      creates.set(id, { entry: entry!, intent });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      rejected.push(quality_create_rejection(intent, "invalid_change"));
    }
  }

  // 先判重再排序，拒绝的变更不能影响其余条目的插入位置。
  const proposed = current
    .filter((entry) => !deletes.has(entry.entry_id))
    .map((entry) => updates.get(entry.entry_id)?.entry ?? entry);
  for (const { entry } of creates.values()) proposed.push(entry);
  for (const group of expanded_duplicate_groups(args.kind, current_by_id, proposed)) {
    const reason = group.some((entry) => rejected_delete_ids.has(entry.entry_id))
      ? "dependency_conflict"
      : "invalid_change";
    for (const { entry_id: id } of group) {
      if (updates.delete(id)) rejected.push(quality_rejection(args.kind, "update", id, reason));
      const create = creates.get(id);
      if (create) {
        creates.delete(id);
        rejected.push(quality_create_rejection(create.intent, reason));
      }
    }
  }

  const entries: QualityRuleEntry[] = [];
  const sortable: Array<{ value: QualityRuleEntry; sort: number; rank: number; line: number }> = [];
  // 同一位置先插入更新，再插入新增。未指定位置的更新保留原序。
  for (const entry of current) {
    if (deletes.has(entry.entry_id)) continue;
    const update = updates.get(entry.entry_id);
    if (update?.sort === undefined) entries.push(update?.entry ?? entry);
    else sortable.push({ value: update.entry, sort: update.sort, rank: 0, line: update.line });
  }
  for (const { entry, intent } of creates.values()) {
    sortable.push({ value: entry, sort: intent.sort, rank: 1, line: intent.line });
  }
  insert_by_sort(entries, sortable);

  // 隐式位移不计入更新，只有显式排序才比较位置。
  const before = new Map(current.map((entry, index) => [entry.entry_id, index]));
  let updated = 0;
  for (const [index, entry] of entries.entries()) {
    const update = updates.get(entry.entry_id);
    if (!update) continue;
    const original = before.get(entry.entry_id)!;
    if (
      !isDeepStrictEqual(current[original], entry) ||
      (update.sort !== undefined && original !== index)
    )
      updated++;
  }
  const summary =
    creates.size || updated || deletes.size
      ? { created: creates.size, updated, deleted: deletes.size }
      : null;
  return { entries, summary, rejected };
}

/** 既有重复组允许维持原规模。改名被拒会恢复旧键，可能使另一组也超出原规模。 */
function expanded_duplicate_groups(
  kind: QualityRuleKind,
  current: ReadonlyMap<string, QualityRuleEntry>,
  proposed: QualityRuleEntry[],
): QualityRuleEntry[][] {
  const key = (entry: QualityRuleEntry) =>
    quality_rule_pattern_key(DUPLICATE_RULE_TYPE_BY_KIND[kind], entry);
  const previous = Map.groupBy(current.values(), key);
  const next = Map.groupBy(proposed, key);
  const conflicts = new Set<string>();
  for (const [name, group] of next) {
    if (group.length > (previous.get(name)?.length ?? 1)) conflicts.add(name);
  }
  // Set 迭代会访问新加入的键，每组最多处理一次，无需反复重排整张表。
  for (const name of conflicts) {
    for (const entry of next.get(name)!) {
      const old = current.get(entry.entry_id);
      if (!old) continue;
      const restored = key(old);
      if (conflicts.has(restored)) continue;
      const group = next.get(restored);
      if (!group) continue; // 此键没有待写入的规则，恢复旧值不会扩大重复组。
      group.push(old);
      if (group.length > previous.get(restored)!.length) conflicts.add(restored);
    }
  }
  return [...conflicts].map((name) => next.get(name)!);
}

/** 同一目标的所有意图都必须命中当前对象及其指纹。 */
function existing_target_rejection(
  kind: QualityRuleKind,
  group: readonly { fp: string }[],
  entry: QualityRuleEntry | undefined,
): "target_missing" | "fp_mismatch" | null {
  if (entry === undefined) return "target_missing";
  const fingerprint = quality_fingerprint(kind, entry);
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
