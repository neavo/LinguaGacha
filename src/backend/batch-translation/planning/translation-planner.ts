import crypto from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { read_json_integer, read_json_record, type MutableJsonRecord } from "../../../domain/json";
import {
  DEFAULT_MODEL_THRESHOLD_CONFIG,
  is_dedicated_translation_model,
} from "../../../domain/model";
import { normalize_context_lines_threshold } from "../../../domain/setting";
import { read_item_source_text_parts } from "../../../shared/item-text";
import type { TextTaskItemRecord } from "../../../shared/text/text-processing";
import { project_text_resource_references } from "../../../shared/text/text-resource-reference";
import { estimate_text_tokens } from "../../llm/token-counter";
import { read_task_item_id, read_task_item_status } from "../translation-item";
import type { TranslationContext } from "./translation-plan-types";

const PLANNING_YIELD_EVERY_ITEMS = 1024;
const MIN_CHUNK_LINES = 8;
const TOKENS_PER_LINE = 16;
const CONTEXT_SKIPPED_STATUSES = new Set(["EXCLUDED", "RULE_SKIPPED", "LANGUAGE_SKIPPED"]);

/** 沿完整工程序列切分已选目标，未选条目仍可提供前后文。 */
export async function build_translation_plan(
  items: TextTaskItemRecord[],
  config: MutableJsonRecord,
  model: MutableJsonRecord,
  signal: AbortSignal,
  target_ids: ReadonlySet<number>,
): Promise<TranslationContext[]> {
  const threshold = read_json_record(model["threshold"]);
  const token_limit = read_json_integer(
    threshold["input_token_limit"],
    DEFAULT_MODEL_THRESHOLD_CONFIG.input_token_limit,
  );
  const line_limit = Math.max(MIN_CHUNK_LINES, Math.trunc(token_limit / TOKENS_PER_LINE));
  const dedicated = is_dedicated_translation_model(model); // 专用模型只消费本批正文。
  const preceding = dedicated
    ? 0
    : normalize_context_lines_threshold(config["preceding_lines_threshold"]);
  const following = dedicated
    ? 0
    : normalize_context_lines_threshold(config["following_lines_threshold"]);
  const contexts: TranslationContext[] = [];
  let chunk: TextTaskItemRecord[] = [];
  let start = 0;
  let end = 0;
  let file_path = "";
  let lines = 0;
  let tokens = 0;

  /** 目标可能不连续，前后文分别从首尾目标的原始位置向外取。 */
  async function finish_chunk(): Promise<void> {
    contexts.push({
      work_unit_id: crypto.randomUUID(),
      items: chunk,
      precedings: await scan_context(items, start - 1, file_path, -1, preceding, signal),
      followings: await scan_context(items, end + 1, file_path, 1, following, signal),
      retry_count: 0,
    });
    chunk = [];
    lines = 0;
    tokens = 0;
  }

  for (const [index, item] of items.entries()) {
    // 按扫描量让出事件循环，稀疏选区也能及时停止。
    if ((index + 1) % PLANNING_YIELD_EVERY_ITEMS === 0) await setImmediate();
    signal.throwIfAborted();
    if (!target_ids.has(read_task_item_id(item))) continue;
    const path = String(item.file_path ?? "");
    let item_lines = 0;
    let item_tokens = 0;
    // 零上限逐条发送。合批时正文和姓名按原文计行，资源替换为短引用后再估算容量。
    if (token_limit > 0) {
      const text = read_item_source_text_parts(item)
        .map((part) => part.text)
        .join("\n");
      item_lines = text.split("\n").filter((line) => line.trim() !== "").length;
      item_tokens = estimate_text_tokens(project_text_resource_references(text).text);
    }
    // 单条超限仍须独立发送，避免丢失目标。
    if (
      chunk.length > 0 &&
      (token_limit <= 0 ||
        path !== file_path ||
        lines + item_lines > line_limit ||
        tokens + item_tokens > token_limit)
    ) {
      await finish_chunk();
    }
    if (chunk.length === 0) {
      start = index;
      file_path = path;
    }
    end = index;
    chunk.push(item);
    lines += item_lines;
    tokens += item_tokens;
  }
  if (chunk.length > 0) await finish_chunk();
  return contexts;
}

/** 在同文件内取相邻前后文，空原文中断扫描。扫描期间定期让出事件循环。 */
async function scan_context(
  items: TextTaskItemRecord[],
  start: number,
  file_path: string,
  direction: -1 | 1,
  limit: number,
  signal: AbortSignal,
): Promise<TextTaskItemRecord[]> {
  const result: TextTaskItemRecord[] = [];
  if (limit === 0) return result;
  let scanned = 0;
  for (let index = start; index >= 0 && index < items.length; index += direction) {
    if (++scanned % PLANNING_YIELD_EVERY_ITEMS === 0) {
      await setImmediate();
    }
    signal.throwIfAborted();
    const item = items[index]!;
    // 文件边界优先于跳过状态，避免跨过异文件的已过滤条目。
    if (String(item.file_path ?? "") !== file_path) break;
    if (CONTEXT_SKIPPED_STATUSES.has(read_task_item_status(item))) continue;
    if (String(item.src ?? "").trim() === "") break;
    result.push(item);
    if (result.length >= limit) break;
  }
  return direction === -1 ? result.reverse() : result;
}
