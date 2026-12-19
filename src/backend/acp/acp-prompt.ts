import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import { create_provider_error } from "../network/provider-error";
import { neutralize_slash_commands, to_acp_prompt_blocks, type AcpPromptBlock } from "./acp-client";

// `agy 1.6.0` 会把超过 10 KiB 的工具正文移到文件中。为多块拼接和版本差异留出 2 KiB。
const TOOL_STEER_TEXT_BYTES = 8 * 1024;
const PROMPT_MAX_BYTES = 160 * 1024; // 实测 agy 1.5.21 在 191,582 字节处静默截断，保留封装余量。
const CURRENT_INPUT_HEAD_SHARE = 0.25; // 优先保留尾部指令和近期内容，头部留给摘要或背景。
const REPLAY_MESSAGE_MAX_BYTES = 24 * 1024; // 仅约束普通历史单条预算，避免冷回放截断已读正文。
const REPLAY_SUMMARY_SHARE = 0.25; // 摘要保留全局目标，近期消息仍拥有大部分预算。
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n"; // Pi Durable 以用户消息载入压缩摘要。
const HISTORY_START = "<conversation_history>"; // 冷启动回放历史的起始包裹标签
const HISTORY_END = "</conversation_history>"; // 冷启动回放历史的结束包裹标签
const HISTORY_GAP = "[... earlier messages omitted ...]"; // 历史超出字节预算时的省略提示
const OMITTED = "[... text omitted ...]";
const MESSAGE_GAP = "\n" + OMITTED + "\n";
const TOOL_HEAD_SHARE = 0.5; // 工具输出中的摘要和错误常分布在首尾两端。
const RESUME_TOOLS = "Continue with the attached tool results. These calls have already run.";
const RESUME_USER = "Use the history as context and answer the latest user request below.";
const STEERED_MCP_ACK = "See the attached tool result."; // 完整结果已追加，不要求模型结束回合。

export type ReplayMessage = Exclude<Message, { role: "system" }>; // 参与回放与增量发送的非系统消息
export type ToolResultMessage = Extract<ReplayMessage, { role: "toolResult" }>; // 工具回填消息
export type ToolResultEntry = { message: ToolResultMessage; call: ToolCall }; // 同名工具按调用身份区分。

/** 图片可能被 `agy` 移出视觉上下文。文本按单次工具回包累计 UTF-8 字节数。 */
export function should_steer_tool_result(message: ToolResultMessage): boolean {
  let text_bytes = 0;
  for (const part of message.content) {
    if (part.type === "image") return true;
    text_bytes += Buffer.byteLength(part.text);
    if (text_bytes > TOOL_STEER_TEXT_BYTES) return true;
  }
  return false;
}

/** 追加完成才用短回执解除 MCP 等待。两条路径都保留原工具的错误状态。 */
export function mcp_result(message: ToolResultMessage, steered: boolean) {
  const content = steered
    ? [{ type: "text", text: STEERED_MCP_ACK }]
    : message.content.flatMap((part) =>
        part.type === "text" ? [{ type: "text", text: part.text }] : [],
      );
  return { content, isError: message.isError };
}

/** 按头尾比例裁剪，并跳过 UTF-8 续字节以保留完整字符。 */
function truncate_utf8(text: string, max_bytes: number, head_share: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max_bytes) return text;
  const available = max_bytes - Buffer.byteLength(MESSAGE_GAP);
  if (available <= 0) return "";

  let head = Math.ceil(available * head_share);
  let tail = bytes.length - (available - head);
  while (head > 0 && (bytes[head]! & 0xc0) === 0x80) head--;
  while (tail < bytes.length && (bytes[tail]! & 0xc0) === 0x80) tail++;
  return bytes.toString("utf8", 0, head) + MESSAGE_GAP + bytes.toString("utf8", tail);
}

/** 从最新文本块向前分配预算。当前输入发生裁剪后，余量不再用于回放。 */
function limit_current_input(blocks: AcpPromptBlock[]) {
  let remaining_bytes = PROMPT_MAX_BYTES;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.type !== "text") continue; // 媒体块独立发送，不挤占文本字节预算。
    const bytes = Buffer.byteLength(block.text);
    if (bytes > remaining_bytes) {
      const text = truncate_utf8(block.text, remaining_bytes, CURRENT_INPUT_HEAD_SHARE);
      return {
        blocks: [
          ...blocks.slice(0, i).filter((earlier) => earlier.type !== "text"),
          ...(text ? [{ ...block, text }] : []),
          ...blocks.slice(i + 1),
        ],
        remaining_bytes: 0,
      };
    }
    remaining_bytes -= bytes;
  }
  return { blocks, remaining_bytes };
}

/** 构造工具结果标题行，运行中追加与冷恢复共用同一格式。 */
function tool_result_header(message: ToolResultMessage, call?: ToolCall): string {
  const args = call ? `(${JSON.stringify(call.arguments)})` : "";
  return `[Tool result: ${message.toolName}${args}${message.isError ? " (error)" : ""}]`;
}

/** 先为每项结果保留完整调用标题和省略标记，再从最近的结果开始分配正文预算。 */
export function build_steer_blocks(entries: readonly ToolResultEntry[]) {
  let extra = PROMPT_MAX_BYTES;
  const prepared = entries.map(({ message, call }) => {
    const header = tool_result_header(message, call) + "\n";
    const body = neutralize_slash_commands(
      message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    );
    const bytes = Buffer.byteLength(body);
    const minimum = Math.min(bytes, Buffer.byteLength(OMITTED));
    extra -= Buffer.byteLength(header) + minimum;
    const images = to_acp_prompt_blocks(message.content.filter((part) => part.type === "image"));
    return { header, body, bytes, minimum, images };
  });
  if (extra < 0)
    throw create_provider_error("Tool results exceed ACP prompt budget", undefined, {
      retryable: false,
    });

  for (const item of prepared.toReversed()) {
    const granted = Math.min(extra, item.bytes - item.minimum);
    extra -= granted;
    const budget = item.minimum + granted;
    if (budget < item.bytes)
      item.body = truncate_utf8(item.body, budget, TOOL_HEAD_SHARE) || OMITTED;
  }
  const blocks = prepared.flatMap<AcpPromptBlock>(({ header, body, images }) => [
    { type: "text", text: header + body },
    ...images,
  ]);
  return { blocks, remaining_bytes: extra };
}

/** 历史只转录正文和工具结果，不在助手回合输出伪调用模板以免模型模仿。 */
function replay_message(message: ReplayMessage, tool_calls: ReadonlyMap<string, ToolCall>) {
  const label =
    message.role === "toolResult"
      ? tool_result_header(message, tool_calls.get(message.toolCallId))
      : message.role === "user"
        ? "[User]"
        : "[Assistant]";
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content
          .flatMap((part) => {
            if (part.type === "text") return [part.text];
            if (part.type === "image") return ["[image]"];
            return [];
          })
          .join("\n");
  if (message.role === "assistant" && !text) return "";
  // 对话内容可能引用同名标签，只有回放包裹标记划分历史边界。
  const body = neutralize_slash_commands(text).replace(
    /<\/?conversation_history>/gu,
    (tag) => `&lt;${tag.slice(1, -1)}&gt;`,
  );
  return `${label}\n${body}`;
}

/** 冷恢复只提升尚未交付的结果。没有在途记录时，按 Pi 最后一条工具调用消息配对。 */
function current_tool_results(
  messages: readonly ReplayMessage[],
  calls: ReadonlyMap<string, ToolCall>,
  pending?: ReadonlySet<string>,
) {
  const last = messages.findLastIndex((m) => m.role === "assistant" || m.role === "user");
  const entries: ToolResultEntry[] = [];
  for (const message of pending ? messages : messages.slice(last + 1)) {
    if (message.role !== "toolResult" || (pending && !pending.has(message.toolCallId))) continue;
    const call = calls.get(message.toolCallId);
    if (!call) throw create_provider_error("Missing ACP tool call");
    entries.push({ message, call });
  }
  if (pending && entries.length !== pending.size)
    throw create_provider_error("Missing ACP tool result");
  return entries;
}

/** 暖会话只发送增量。冷启动先安放用户输入或待交付结果，再回放摘要和近期历史。 */
export function build_prompt_blocks(
  transcript: readonly ReplayMessage[],
  offset: number,
  pending?: ReadonlySet<string>,
): AcpPromptBlock[] {
  const messages = offset ? transcript.slice(offset) : transcript;
  const last = messages.at(-1);
  if (!last) return [];
  if ((offset > 0 || messages.length === 1) && messages.every((m) => m.role === "user"))
    return limit_current_input(messages.flatMap((m) => to_acp_prompt_blocks(m.content))).blocks;

  const calls = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part);
  }

  const resuming = last.role === "toolResult";
  const entries = resuming ? current_tool_results(messages, calls, pending) : [];
  const { blocks: current, remaining_bytes } =
    last.role === "user"
      ? limit_current_input(to_acp_prompt_blocks(last.content))
      : build_steer_blocks(entries);
  const included = new Set(entries.map(({ message }) => message));
  const history =
    last.role === "user"
      ? messages.slice(0, -1)
      : messages.filter((message) => message.role !== "toolResult" || !included.has(message));

  // 续跑时保留本轮先前工具的图片；其正文仍是普通历史，不能挤掉最新一批结果。
  const boundary = history.findLastIndex(
    (m) => m.role === "user" || (m.role === "assistant" && m.stopReason !== "toolUse"),
  );
  const images = resuming
    ? history
        .slice(boundary + 1)
        .flatMap((m) =>
          m.role === "toolResult"
            ? to_acp_prompt_blocks(m.content.filter((p) => p.type === "image"))
            : [],
        )
    : [];
  const instruction = resuming ? RESUME_TOOLS : RESUME_USER;
  const instruction_bytes = Buffer.byteLength(instruction);
  const wrapper_bytes = Buffer.byteLength([HISTORY_START, HISTORY_GAP, HISTORY_END].join("\n"));
  let remaining = remaining_bytes - wrapper_bytes - instruction_bytes;
  const tail: AcpPromptBlock[] = [...images, ...current];
  if (resuming && remaining_bytes >= instruction_bytes)
    tail.unshift({ type: "text", text: instruction });
  if (remaining <= 0) return tail;

  const first = history[0];
  const summary =
    first?.role === "user" && contentText(first.content).startsWith(SUMMARY_PREFIX)
      ? truncate_utf8(replay_message(first, calls), Math.floor(remaining * REPLAY_SUMMARY_SHARE), 1)
      : "";
  if (summary) remaining -= Buffer.byteLength(summary) + 1;

  const recent: string[] = [];
  let omitted = false;
  for (let i = history.length - 1; i >= (summary ? 1 : 0); i--) {
    const message = history[i]!;
    const rendered = replay_message(message, calls);
    if (!rendered) continue;
    const text = truncate_utf8(
      rendered,
      REPLAY_MESSAGE_MAX_BYTES,
      message.role === "toolResult" ? TOOL_HEAD_SHARE : 1,
    );
    const bytes = Buffer.byteLength(text) + 1;
    if (bytes > remaining) {
      omitted = true;
      break;
    }
    recent.push(text);
    remaining -= bytes;
  }

  if (!summary && !recent.length) return tail;
  const replay = [
    HISTORY_START,
    summary,
    omitted ? HISTORY_GAP : "",
    ...recent.reverse(),
    HISTORY_END,
  ]
    .filter(Boolean)
    .join("\n");
  if (last.role === "user") tail.unshift({ type: "text", text: instruction });
  return [{ type: "text", text: replay }, ...tail];
}
