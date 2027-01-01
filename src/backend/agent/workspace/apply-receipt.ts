import { is_json_record, type JsonRecord, type JsonValue } from "../../../domain/json";
import type { AppliedFiles } from "../../../shared/project-file-changes";
import { JsonTool } from "../../../shared/utils/json-tool";
import type {
  AgentWorkspaceAppliedSummary,
  AgentWorkspaceRejectedChange,
} from "../../project/agent-workspace-write";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "./runtime/policy";

/** `workspace_apply` 完整原始回执结构。 */
export type AgentWorkspaceApplyReceipt = JsonRecord & {
  status: "applied" | "partial" | "rejected" | "unchanged";
  applied: AgentWorkspaceAppliedSummary;
  rejected: AgentWorkspaceRejectedChange[];
  cleared: boolean;
  revisions: JsonRecord;
  directory_changes?: string[];
};

/** 构造内联回执的可选上下文。 */
export type BuildInlineApplyReceiptOptions = Readonly<{
  receiptFile?: string | undefined; // 完整回执成功落盘后的工作区相对路径
  rawBytes?: number | undefined; // 调用方已测出原始序列化字节数时传入，避免重复序列化大回执
}>;

type ByteBudget = { used: number; readonly max: number };

const SAMPLE_STRING_MAX_BYTES = 512; // 单条代表记录内的字符串上限，防止单条错误吃满预算
const SAMPLE_ARRAY_MAX_ITEMS = 5; // `conflicts` 等嵌套数组的代表条目上限
const ELLIPSIS = "...";

/** 按内联字节上限生成 `workspace_apply` 回执：未超限原样返回，超限时返回严格有界摘要。 */
export function build_inline_apply_receipt(
  receipt: AgentWorkspaceApplyReceipt,
  options: BuildInlineApplyReceiptOptions = {},
): JsonRecord {
  const max_bytes = AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes;
  const raw_bytes = options.rawBytes ?? json_bytes(receipt);
  if (raw_bytes <= max_bytes) return receipt;

  const rejected: JsonRecord[] = [];
  const inline: JsonRecord = {
    status: receipt.status,
    applied: receipt.applied,
    rejected,
    cleared: receipt.cleared,
    revisions: receipt.revisions,
    ...(receipt.directory_changes?.length
      ? { directory_changes: [...receipt.directory_changes] }
      : {}),
    ...(receipt.rejected.length > 0 ? { rejected_total: receipt.rejected.length } : {}),
    truncated: true,
    ...(options.receiptFile === undefined ? {} : { receipt_file: options.receiptFile }),
  };

  // 仅当去掉 `rejected` 明细后的骨架仍超限时，再按预算裁剪文件明细与目录副作用列表。
  let used = json_bytes(inline);
  if (used > max_bytes) {
    used = trim_large_apply_sections(inline, receipt, max_bytes);
  }
  if (receipt.rejected.length > 0 && used < max_bytes) {
    fill_rejected_summary(rejected, receipt.rejected, { used, max: max_bytes });
  }
  return inline;
}

/** 序列化任意 JSON 值的精确 UTF-8 字节数。 */
function json_bytes(value: unknown): number {
  return Buffer.byteLength(JsonTool.stringifyStrict(value));
}

/** 按完整 UTF-8 字符边界截断超长文本，并附加省略标记。 */
function clip_text(text: string): string {
  if (Buffer.byteLength(text) <= SAMPLE_STRING_MAX_BYTES) return text;
  const buffer = Buffer.alloc(SAMPLE_STRING_MAX_BYTES - ELLIPSIS.length);
  return `${buffer.toString("utf8", 0, buffer.write(text))}${ELLIPSIS}`;
}

/** 往 JSON 数组追加元素，仅在不超出总字节上限时生效并累加精确增量。 */
function try_push_within_budget<T extends JsonValue>(
  list: T[],
  item: T,
  budget: ByteBudget,
): boolean {
  const delta = json_bytes(item) + (list.length === 0 ? 0 : 1);
  if (budget.used + delta > budget.max) return false;
  list.push(item);
  budget.used += delta;
  return true;
}

/** 按 `(scope, kind, op, reason, path, message)` 聚合被拒记录，保留首条代表并按频次降序。 */
function group_rejected_changes(
  rows: readonly AgentWorkspaceRejectedChange[],
): { sample: AgentWorkspaceRejectedChange; count: number }[] {
  const groups = new Map<string, { sample: AgentWorkspaceRejectedChange; count: number }>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.scope,
      row["kind"] ?? null,
      row.op,
      row.reason,
      row["path"] ?? null,
      row["message"] ?? null,
    ]);
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, { sample: row, count: 1 });
    else existing.count += 1;
  }
  return [...groups.values()].sort((left, right) => right.count - left.count);
}

/** 截断代表记录中的长文本与冲突列表（如 `message`、`conflicts`），标量字段原样保留。 */
function clip_sample_field(value: JsonValue): JsonValue {
  if (typeof value === "string") return clip_text(value);
  if (Array.isArray(value)) return value.slice(0, SAMPLE_ARRAY_MAX_ITEMS).map(clip_sample_field);
  if (is_json_record(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, clip_sample_field(entry)]),
    );
  }
  return value;
}

/** 构造带 `count` 的代表记录，防止单条超长错误字段吃满内联预算。 */
function build_rejected_sample(sample: AgentWorkspaceRejectedChange, count: number): JsonRecord {
  const compacted: JsonRecord = {};
  for (const [key, value] of Object.entries(sample)) {
    if (key === "count") continue;
    compacted[key] = clip_sample_field(value);
  }
  compacted["count"] = count;
  return compacted;
}

/** 在剩余预算内按频次降序填入聚合后的被拒代表记录，放不下即停。 */
function fill_rejected_summary(
  rejected: JsonRecord[],
  rows: readonly AgentWorkspaceRejectedChange[],
  budget: ByteBudget,
): void {
  for (const { sample, count } of group_rejected_changes(rows)) {
    if (!try_push_within_budget(rejected, build_rejected_sample(sample, count), budget)) break;
  }
}

/** 仅当 `applied.files` 或 `directory_changes` 本身撑破上限时，按剩余预算裁剪对应明细数组。 */
function trim_large_apply_sections(
  inline: JsonRecord,
  receipt: AgentWorkspaceApplyReceipt,
  max_bytes: number,
): number {
  const files = receipt.applied.files;
  const directories = receipt.directory_changes;
  let trimmed_files: AppliedFiles | undefined;

  if (directories?.length) inline["directory_changes"] = [];
  if (files !== undefined) {
    trimmed_files = {
      created: [],
      replaced: [],
      updated: files.updated,
      deleted: files.deleted,
    };
    inline["applied"] = { ...receipt.applied, files: trimmed_files };
  }

  const budget: ByteBudget = { used: json_bytes(inline), max: max_bytes };
  if (budget.used >= budget.max) return budget.used;

  // 目录副作用影响磁盘恢复且通常体量很小，优先于海量文件明细保留。
  if (directories?.length) {
    const kept = inline["directory_changes"] as string[];
    for (const dir of directories) {
      if (!try_push_within_budget(kept, clip_text(dir), budget)) break;
    }
    if (kept.length === 0) {
      delete inline["directory_changes"];
      budget.used = json_bytes(inline);
    }
  }

  if (files !== undefined && trimmed_files !== undefined) {
    fill_applied_files(trimmed_files, files, budget);
  }
  return budget.used;
}

/** 在给定字节预算内依次保留文件条目骨架、`parse_failed` 与 `contested`，不引入额外字段。 */
function fill_applied_files(target: AppliedFiles, source: AppliedFiles, budget: ByteBudget): void {
  for (const entry of source.created) {
    const item = {
      source_path: clip_text(entry.source_path),
      files: entry.files,
      items: entry.items,
      inherited: entry.inherited,
      contested: [] as number[][],
      parse_failed: [] as string[],
    };
    if (!try_push_within_budget(target.created, item, budget)) break;
  }

  for (const entry of source.replaced) {
    const item = {
      file_path: clip_text(entry.file_path),
      source_path: clip_text(entry.source_path),
      preserved: entry.preserved,
      inherited: entry.inherited,
      contested: [] as number[][],
    };
    if (!try_push_within_budget(target.replaced, item, budget)) break;
  }

  // 解析失败优先级高于争议组，尽量完整保留受影响资产路径。
  for (let i = 0; i < target.created.length; i++) {
    const dest = target.created[i]!.parse_failed;
    for (const failed_path of source.created[i]!.parse_failed) {
      if (!try_push_within_budget(dest, clip_text(failed_path), budget)) return;
    }
  }

  for (let i = 0; i < target.created.length; i++) {
    const dest = target.created[i]!.contested;
    for (const group of source.created[i]!.contested) {
      if (!try_push_within_budget(dest, [...group], budget)) return;
    }
  }
  for (let i = 0; i < target.replaced.length; i++) {
    const dest = target.replaced[i]!.contested;
    for (const group of source.replaced[i]!.contested) {
      if (!try_push_within_budget(dest, [...group], budget)) return;
    }
  }
}
