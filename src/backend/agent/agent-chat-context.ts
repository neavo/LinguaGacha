import type { Model, Api, AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import type { ContextView } from "@earendil-works/pi-durable";
import type { AgentContextSnapshot } from "../../shared/agent";

export const AGENT_KEEP_RECENT_TOKENS = 32_000; // 压缩后保留的近期上下文 token 下限
// SDK `ContextRange` 冻结并复用历史 `Message` 引用，缓存可避免每新增条目重复序列化旧工具参数。
const MESSAGE_TOKEN_CACHE = new WeakMap<Message, number>();

/** 复用冻结消息的估算结果，避免随历史增长重复计算旧消息 token。 */
function estimate_cached_message_tokens(message: Message): number {
  const cached = MESSAGE_TOKEN_CACHE.get(message);
  if (cached !== undefined) return cached;
  const tokens = estimateMessageTokens(message);
  MESSAGE_TOKEN_CACHE.set(message, tokens);
  return tokens;
}

/** 条目身份决定用量是否覆盖当前前缀。时间戳相同的摘要与响应也不会误用旧用量。 */
export function read_agent_chat_context(
  view: ContextView,
  model: Model<Api> | null,
): AgentContextSnapshot {
  const limits =
    model === null
      ? null
      : { context_window: model.contextWindow, max_output_tokens: model.maxTokens };
  // 尚无模型上下文消息时保持 `tokens: null`，避免空对话仅因打开存储就触发上下文快照变化。
  if (view.messages.length === 0) return { tokens: null, compactable: false, limits };
  const measured = read_measured_message(view);
  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let tokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
  let estimated = 0;
  for (const [index, message] of view.messages.entries()) {
    const count = estimate_cached_message_tokens(message);
    estimated += count;
    if (index >= from) tokens += count;
  }
  // SDK 把压缩标记放在首位，只有 ID 更大的新条目才允许再次压缩。
  const beyond_head = view.head === undefined || view.entries.at(-1)!.id > view.head.id;
  return {
    tokens,
    compactable: beyond_head && estimated > AGENT_KEEP_RECENT_TOKENS,
    limits,
  };
}

/** SDK 为每条记录提供对应消息。只有触及已计量前缀的编辑会使旧用量失效。 */
function read_measured_message(view: ContextView): AssistantMessage | undefined {
  const boundary = view.head?.id ?? 0;
  let firstEdited = Number.POSITIVE_INFINITY; // 后续编辑触及的最早身份，其后的响应覆盖了失效前缀
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i]!;
    // 倒序累计编辑目标，单次扫描排除失效响应，较早且未覆盖编辑目标的响应仍可使用。
    for (const edit of entry.edits ?? []) firstEdited = Math.min(firstEdited, edit.target);
    if (entry.id <= boundary || entry.id >= firstEdited) continue;
    const message = view.contributions[i]!.findLast(
      (message): message is AssistantMessage =>
        message.role === "assistant" && calculateContextTokens(message.usage) > 0,
    );
    if (message !== undefined) return message;
  }
  return undefined;
}
