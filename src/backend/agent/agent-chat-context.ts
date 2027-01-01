import type { Message } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { AgentContextSnapshot } from "../../shared/agent";

export const AGENT_KEEP_RECENT_TOKENS = 32_000; // 压缩后保留的近期上下文 token 下限
const EXCLUDED_STOP_REASONS = new Set(["aborted", "error", "deferred"]); // 与 SDK `context.js` 保持一致的排除终态
// `AgentChatView` 长期持有不可变 `EntryRecord` 及其内部 `Message` 引用，缓存避免每新增条目重复估算旧历史。
const MESSAGE_TOKEN_CACHE = new WeakMap<Message, number>();

/** 复用稳定消息引用的估算结果，避免随历史增长重复计算旧消息 token。 */
function estimate_cached_message_tokens(message: Message): number {
  const cached = MESSAGE_TOKEN_CACHE.get(message);
  if (cached !== undefined) return cached;
  const tokens = estimateMessageTokens(message);
  MESSAGE_TOKEN_CACHE.set(message, tokens);
  return tokens;
}

type EntryEdit = NonNullable<EntryRecord["edits"]>[number]; // 单条上下文编辑记录
type MeasuredPoint = Readonly<{ entry_index: number; message_index: number; tokens: number }>; // 最新有效计量响应在活跃贡献中的定位

/** 按 SDK `deriveRange` 规则从有序可见条目直接推导活跃上下文，避免每次提交重扫存储。 */
export function read_agent_chat_context(records: readonly EntryRecord[]): AgentContextSnapshot {
  const head = records.findLast((entry) => entry.head !== undefined);
  const range = head === undefined ? records : records.filter((entry) => entry.id >= head.head!);
  // 范围内全部编辑均生效（含被裁剪的旧头标记），同目标以后写为准。
  const edits = new Map<number, EntryEdit>();
  for (const entry of range) {
    for (const edit of entry.edits ?? []) edits.set(edit.target, edit);
  }
  const active =
    head === undefined ? range : [head, ...range.filter((entry) => entry.head === undefined)];
  const contributions = active.map((entry) => contribute_messages(entry, edits.get(entry.id)));
  const measured = read_measured_point(head, active, contributions);
  let tokens = measured?.tokens ?? 0;
  let estimated = 0;
  let has_messages = false;
  for (let i = 0; i < contributions.length; i++) {
    const list = contributions[i]!;
    for (let j = 0; j < list.length; j++) {
      has_messages = true;
      const count = estimate_cached_message_tokens(list[j]!);
      estimated += count;
      if (
        measured === undefined ||
        i > measured.entry_index ||
        (i === measured.entry_index && j > measured.message_index)
      )
        tokens += count;
    }
  }
  // 尚无模型上下文消息时保持 `tokens: null`，避免空对话仅因打开存储就触发上下文快照变化。
  if (!has_messages) return { tokens: null, compactable: false };
  // 压缩标记位于首位；只有其后出现新的有效 `user` 或 `assistant` 消息时才允许再次压缩，
  // 排除仅追加 `SystemEntry` 或被排除终态的失败助手条目导致的误报。
  const beyond_head =
    head === undefined ||
    active.some(
      (entry, index) =>
        entry.id > head.id &&
        contributions[index]!.some(
          (message) => message.role === "user" || message.role === "assistant",
        ),
    );
  return {
    tokens,
    compactable: beyond_head && estimated > AGENT_KEEP_RECENT_TOKENS,
  };
}

/** 单条活跃记录经编辑与排除终态后的模型消息列表，保持原 `Message` 引用稳定。 */
function contribute_messages(entry: EntryRecord, edit: EntryEdit | undefined): readonly Message[] {
  if (edit?.action === "omit") return [];
  const messages = edit?.action === "replace" ? edit.messages : (entry.model ?? []);
  return messages.filter(
    (message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason),
  );
}

/** 只有触及已计量前缀的编辑会使旧用量失效；较早且未受影响的响应仍可使用。 */
function read_measured_point(
  head: EntryRecord | undefined,
  entries: readonly EntryRecord[],
  contributions: readonly (readonly Message[])[],
): MeasuredPoint | undefined {
  const boundary = head?.id ?? 0;
  let firstEdited = Number.POSITIVE_INFINITY; // 后续编辑触及的最早身份，其后的响应覆盖了失效前缀
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    // 倒序累计编辑目标，单次扫描排除失效响应，较早且未覆盖编辑目标的响应仍可使用。
    for (const edit of entry.edits ?? []) firstEdited = Math.min(firstEdited, edit.target);
    if (entry.id <= boundary || entry.id >= firstEdited) continue;
    const list = contributions[i]!;
    for (let j = list.length - 1; j >= 0; j--) {
      const message = list[j]!;
      if (message.role !== "assistant") continue;
      const tokens = calculateContextTokens(message.usage);
      if (tokens > 0) return { entry_index: i, message_index: j, tokens };
    }
  }
  return undefined;
}
