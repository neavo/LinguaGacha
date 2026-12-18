import { addAbortListener } from "node:events";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type Api,
  type Message,
  type ToolCall,
  type Tool,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import { read_json_record, read_json_string } from "../../domain/json";
import { AppError } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import {
  AcpClient,
  neutralize_slash_commands,
  normalize_acp_usage,
  to_acp_prompt_blocks,
  type AcpPromptBlock,
  type AcpPromptResult,
} from "./acp-client";
import { open_mcp_bridge } from "./acp-mcp-bridge";

const TOOL_WAIT_MS = 3_600_000; // 回收长时间等待 Pi 回填工具结果的会话。
const TOOL_HANDOFF_MS = 150_000; // 在 `agy` 的 180 秒 MCP 超时前结束等待。
// `agy 1.6.0` 会把超过 10 KiB 的工具正文移到文件中。为多块拼接和版本差异留出 2 KiB。
const TOOL_HANDOFF_TEXT_BYTES = 8 * 1024;
const TOOL_HANDOFF_ACK = {
  content: [
    {
      type: "text",
      text: "[TOOL_PENDING] Do not call any more tools right now; end your turn immediately. The completed tool result will be delivered to you in the next message.",
    },
  ],
  isError: false,
} as const;
// ACP 的 tools/call 没有批次边界；短暂防抖聚合常规并发调用，迟到项由续跑阶段再次交付。
const CALL_GROUP_MS = 50;
const PROMPT_MAX_BYTES = 160 * 1024; // 实测 agy 1.5.21 在 191,582 字节处静默截断，保留封装余量。
const CURRENT_INPUT_HEAD_SHARE = 0.25; // 优先保留尾部指令和近期内容，头部留给摘要或背景。
const REPLAY_MESSAGE_MAX_BYTES = 24 * 1024; // 覆盖常见完整技能文档与工具输出，避免冷回放截断已读正文。
const REPLAY_SUMMARY_SHARE = 0.25; // 摘要保留全局目标，近期消息仍拥有大部分预算。
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n"; // Pi Durable 以用户消息载入压缩摘要。
const HISTORY_START = "<conversation_history>"; // 冷启动回放历史的起始包裹标签
const HISTORY_END = "</conversation_history>"; // 冷启动回放历史的结束包裹标签
const HISTORY_GAP = "[... earlier messages omitted ...]"; // 历史超出字节预算时的省略提示
const MESSAGE_GAP = "\n[... text omitted ...]\n"; // 单条消息头尾裁剪时的中间省略标记

type ReplayMessage = Exclude<Message, { role: "system" }>; // 参与回放与增量发送的非系统消息
type ToolResultMessage = Extract<ReplayMessage, { role: "toolResult" }>; // 工具回填消息

/** 图片可能被 `agy` 移出视觉上下文。文本按单次工具回包累计 UTF-8 字节数。 */
function should_handoff_tool_result(message: ToolResultMessage): boolean {
  let text_bytes = 0;
  for (const part of message.content) {
    if (part.type === "image") return true;
    text_bytes += Buffer.byteLength(part.text);
    if (text_bytes > TOOL_HANDOFF_TEXT_BYTES) return true;
  }
  return false;
}

/** 按头尾比例裁剪，并跳过 UTF-8 续字节以保留完整字符。 */
function truncate_utf8(text: string, max_bytes: number, head_share: number) {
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

/** 构造工具结果标题行，回放与延后投递共用同一格式。 */
function tool_result_header(message: ToolResultMessage, call?: ToolCall) {
  const args = call ? `(${JSON.stringify(call.arguments)})` : "";
  return `[Tool result: ${message.toolName}${args}${message.isError ? " (error)" : ""}]`;
}

/** 历史只转录正文和工具结果，不在助手回合输出伪调用模板以免模型模仿。 */
function replay_message(message: ReplayMessage, tool_calls?: ReadonlyMap<string, ToolCall>) {
  const label =
    message.role === "toolResult"
      ? tool_result_header(message, tool_calls?.get(message.toolCallId))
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

/** 同一次调用的说明和图片相邻，保留调用参数以区分同名工具。 */
function append_tool_result_blocks(
  blocks: AcpPromptBlock[],
  message: ToolResultMessage,
  call?: ToolCall,
) {
  const text = message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  blocks.push({
    type: "text",
    text: tool_result_header(message, call) + "\n" + neutralize_slash_commands(text),
  });
  blocks.push(...to_acp_prompt_blocks(message.content.filter((part) => part.type === "image")));
}

/** 超时后 Pi 才交回的结果接在已收集的结果之后。缺失调用时改用完整历史重建会话。 */
function append_handoff_results(
  blocks: AcpPromptBlock[],
  calls: readonly ToolCall[],
  trailing: readonly ReplayMessage[],
): boolean {
  const by_id = new Map(calls.map((call) => [call.id, call]));
  for (const message of trailing) {
    if (message.role === "toolResult") {
      append_tool_result_blocks(blocks, message, by_id.get(message.toolCallId));
      by_id.delete(message.toolCallId);
    } else if (message.role === "user") {
      blocks.push(...to_acp_prompt_blocks(message.content));
    }
  }
  return by_id.size === 0;
}

/** 冷启动先给当前请求留足字节，再装入摘要和连续的最近历史。 */
function prompt_blocks(transcript: ReplayMessage[], offset: number): AcpPromptBlock[] {
  const messages = offset ? transcript.slice(offset) : transcript;
  // 暖会话的用户增量与单条摘要请求都走直发，冷态多轮历史需要回放。
  const direct = (offset > 0 || messages.length === 1) && messages.every((m) => m.role === "user");
  const last = messages.at(-1);
  const user = last?.role === "user" ? last : undefined;
  const input = direct
    ? messages.flatMap((message) => to_acp_prompt_blocks(message.content))
    : user
      ? to_acp_prompt_blocks(user.content)
      : [];
  const { blocks: current, remaining_bytes } = limit_current_input(input);
  if (direct || !messages.length) return current;

  const history = user ? messages.slice(0, -1) : messages;
  // Pi 会为迟到的工具另发 `toolUse`。续跑时保留这一轮连续调用的图片，已结束的对话轮次只回放文本。
  const boundary = history.findLastIndex(
    (message) =>
      message.role === "user" ||
      (message.role === "assistant" && (user !== undefined || message.stopReason !== "toolUse")),
  );
  const trailing_images = history
    .slice(boundary + 1)
    .flatMap((message) =>
      message.role === "toolResult"
        ? to_acp_prompt_blocks(message.content.filter((part) => part.type === "image"))
        : [],
    );
  const tool_calls = new Map<string, ToolCall>();
  for (const message of history) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "toolCall") tool_calls.set(part.id, part);
    }
  }
  const instruction = user
    ? "Use the history as reference. Respond to the latest user message below."
    : last?.role === "toolResult"
      ? "Continue from the tool results above. The tool calls have already run."
      : "";
  let remaining =
    remaining_bytes -
    Buffer.byteLength([HISTORY_START, HISTORY_GAP, HISTORY_END].join("\n")) -
    Buffer.byteLength(instruction);
  if (remaining <= 0) return [...trailing_images, ...current];

  const first = history[0];
  const summary =
    first?.role === "user" && contentText(first.content).startsWith(SUMMARY_PREFIX)
      ? truncate_utf8(replay_message(first), Math.floor(remaining * REPLAY_SUMMARY_SHARE), 1)
      : "";
  if (summary) remaining -= Buffer.byteLength(summary) + 1;

  const recent: string[] = [];
  const start = summary ? 1 : 0; // 摘要已单独纳入，倒序扫描时跳过。
  let omitted = false;
  for (let i = history.length - 1; i >= start; i--) {
    const message = history[i]!;
    const rendered = replay_message(message, tool_calls);
    if (!rendered) continue;
    const text = truncate_utf8(
      rendered,
      REPLAY_MESSAGE_MAX_BYTES,
      message.role === "toolResult" ? 0.5 : 1,
    );
    const bytes = Buffer.byteLength(text) + 1;
    if (bytes > remaining) {
      omitted = true;
      break;
    }
    recent.push(text);
    remaining -= bytes;
  }
  if (!summary && !recent.length && user) return [...trailing_images, ...current];
  const replay = [
    HISTORY_START,
    summary,
    omitted ? HISTORY_GAP : "",
    ...recent.reverse(),
    HISTORY_END,
  ]
    .filter(Boolean)
    .join("\n");
  return [
    { type: "text", text: replay },
    ...(instruction ? [{ type: "text" as const, text: instruction }] : []),
    ...trailing_images,
    ...current,
  ];
}

/** 将已分类的可重试供应商错误映射为 Pi-ai 可识别的状态前缀。 */
function format_stream_error(error: unknown): string {
  if (error instanceof AppError && error.diagnostic_context["retryable"] === true) {
    const status =
      typeof error.diagnostic_context["status"] === "number"
        ? error.diagnostic_context["status"]
        : 503;
    return status === 429 ? "429: Antigravity rate limit reached" : `${status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
/** 将生成块和挂起的工具调用写入同一条 Pi 助手消息。 */
class Writer {
  readonly stream = createAssistantMessageEventStream();
  readonly message: AssistantMessage;
  ended = false;
  /** 在首个文本或工具事件前发布临时助手消息。 */
  constructor(model: Model<Api>) {
    this.message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      timestamp: Date.now(),
      usage: {
        ...normalize_acp_usage({}),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
    };
    this.stream.push({ type: "start", partial: this.message });
  }
  private open_index: number | undefined;
  /** Pi 要求在切换内容类型或结束消息前提交上一块。 */
  private finish_block() {
    const i = this.open_index;
    if (i === undefined) return;
    const block = this.message.content[i];
    if (block?.type === "text")
      this.stream.push({
        type: "text_end",
        contentIndex: i,
        content: block.text,
        partial: this.message,
      });
    if (block?.type === "thinking")
      this.stream.push({
        type: "thinking_end",
        contentIndex: i,
        content: block.thinking,
        partial: this.message,
      });
    this.open_index = undefined;
  }
  /** 同类型增量复用当前块，类型切换时先提交旧块。 */
  chunk(type: "text" | "thinking", delta: string) {
    if (this.ended) return;
    const partial = this.message;
    if (this.open_index === undefined || partial.content[this.open_index]?.type !== type) {
      this.finish_block();
      this.open_index = partial.content.length;
      partial.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
      this.stream.push({
        type: type === "text" ? "text_start" : "thinking_start",
        contentIndex: this.open_index,
        partial,
      });
    }
    const contentIndex = this.open_index;
    const block = partial.content[contentIndex];
    if (block?.type === "text") {
      block.text += delta;
      this.stream.push({ type: "text_delta", contentIndex, delta, partial });
    }
    if (block?.type === "thinking") {
      block.thinking += delta;
      this.stream.push({ type: "thinking_delta", contentIndex, delta, partial });
    }
  }
  /** 工具调用进入同一助手消息，并保持 HTTP 回环等待后续结果。 */
  tool(call: ToolCall) {
    if (this.ended) return;
    this.finish_block();
    const partial = this.message,
      contentIndex = partial.content.length;
    partial.content.push(call);
    this.stream.push({ type: "toolcall_start", contentIndex, partial });
    this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial });
  }
  /** 正常结束当前助手消息并提交最终停止原因。 */
  done(reason: "stop" | "toolUse" | "length") {
    if (this.ended) return;
    this.ended = true;
    this.finish_block();
    this.message.stopReason = reason;
    this.stream.push({ type: "done", reason, message: this.message });
  }
  /** 失败时终止临时消息；主动取消不向界面重复展示错误。 */
  fail(error: unknown, aborted: boolean) {
    if (this.ended) return;
    this.ended = true;
    this.finish_block();
    const reason = aborted ? "aborted" : "error";
    this.message.stopReason = reason;
    this.message.errorMessage = format_stream_error(error);
    this.stream.push({ type: "error", reason, error: this.message });
  }
}

type OpenClient = (
  isolated: boolean,
  signal: AbortSignal,
) => Promise<{ client: AcpClient; release: () => Promise<void> }>;
// 正常收束和长工具超时都要把已收集的结果与已发生的用量交给下一次请求。
type ToolDelivery = { blocks: AcpPromptBlock[]; usage: ReturnType<typeof normalize_acp_usage> };
type ActivePrompt = {
  response: Promise<AcpPromptResult>;
  tool_context?: ReplayMessage[];
  delivery: ToolDelivery;
  replied?: boolean; // 工具队列清空后收到回复，后续调用不能再归入这一批。
};
/** 一个 ACP 会话可跨多次 Pi 流调用，工具结果必须交回原来的 prompt。 */
class Binding {
  readonly controller = new AbortController(); // 关闭绑定时统一中止会话初始化与在途 prompt
  private lease?: Awaited<ReturnType<OpenClient>>; // 已借用的 ACP 客户端租约
  private bridge?: Awaited<ReturnType<typeof open_mcp_bridge>>; // 本会话专用的回环 MCP 工具桥
  private session = ""; // 对端分配的 ACP sessionId
  private prompt: ActivePrompt | undefined; // 当前在途的 ACP prompt 及其估算上下文
  private level?: string; // 显式档位切回 DEFAULT 需要重建会话。
  private setup?: Promise<void>; // 去重并发初始化的共享 Promise
  private tool_timer?: NodeJS.Timeout; // 仅在已交还 writer、等待外部工具时启动。
  private handoff_timer: NodeJS.Timeout | undefined; // 在 agy 180s MCP 超时前安全收束原 prompt。
  private handoff:
    | {
        calls: ToolCall[];
        delivery: ToolDelivery;
        settled: Promise<boolean>;
        settle: (ok: boolean) => void;
      }
    | undefined; // 长工具超时后转交延后投递的工具批次与收束状态。
  private deferred_turn: ReturnType<typeof Promise.withResolvers<boolean>> | undefined; // 等待原请求决定当前流是否需要回放。
  private group?: NodeJS.Timeout; // 聚合常规并发工具调用的短暂防抖定时器
  private writer?: Writer; // 当前活跃的 Pi 流式消息写入器
  private consumed = 0; // ACP 已接收的消息数，包含已交付的助手回复。
  private detach = () => {}; // 解绑当前流调用方的取消监听
  private pending = new Map<
    string,
    { call: ToolCall; reply: ReturnType<typeof Promise.withResolvers<unknown>>; sent: boolean }
  >(); // 等待 Pi 执行并回填结果的挂起工具调用表
  closing?: Promise<void>; // 去重并发关闭的共享 Promise
  /** 仍在生成、等待工具回填或收束转交的绑定不能直接重放历史。 */
  get idle() {
    return !this.writer && !this.pending.size && !this.handoff;
  }
  /** 只有回放需要复用空白的 `writer`，先解除绑定，避免关闭旧会话时误报取消。 */
  private settle_deferred_turn(ok: boolean) {
    if (!ok) {
      delete this.writer;
      this.detach();
    }
    const turn = this.deferred_turn;
    this.deferred_turn = undefined;
    turn?.resolve(ok);
  }
  /** 超时转交必须等原请求结束。调用方取消等待时保留仍在运行的会话。 */
  async wait_handoff(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.controller.signal.aborted) return false;
    const pending = this.handoff?.settled;
    if (!pending) return true;
    if (!signal) return await pending;
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    try {
      return await Promise.race([pending, cancelled.promise]);
    } finally {
      listener[Symbol.dispose]();
    }
  }
  /** 绑定固定的分支、工具声明和资源回收入口。 */
  constructor(
    readonly identity: string,
    readonly boundary: symbol,
    private system: string,
    private readonly tools: Tool[],
    private readonly warm: boolean,
    readonly chat_id: string,
    private readonly open: OpenClient,
    private readonly version: string,
    private readonly remove: () => void,
    private readonly fail_continuation: (ids: string[], error: unknown) => void,
    private readonly report: (error: unknown) => void,
  ) {}

  /** 核对 ACP 已接收的前缀能否继续使用。 */
  matches(system: string, messages: ReplayMessage[]): boolean {
    // 在途重入由 run 拒绝。已结束的流必须在 SDK 前缀中找得到刚交付的助手回复。
    return (
      this.system === system &&
      this.consumed <= messages.length &&
      (this.writer !== undefined ||
        this.consumed === 0 ||
        messages[this.consumed - 1]?.role === "assistant")
    );
  }
  /** 一次交付已到达的工具调用，HTTP 响应挂起至下一次 Pi 流带回结果。 */
  private emit_tools() {
    clearTimeout(this.group);
    if (!this.writer || !this.pending.size) return;
    for (const entry of this.pending.values())
      if (!entry.sent) {
        this.writer.tool(entry.call);
        entry.sent = true;
      }
    this.consumed++;
    this.writer.done("toolUse");
    delete this.writer;
    this.detach();
    this.settle_deferred_turn(true);
    this.tool_timer = setTimeout(() => {
      void this.close().catch(this.report);
    }, TOOL_WAIT_MS);
    this.tool_timer.unref();
    clearTimeout(this.handoff_timer);
    this.handoff_timer = setTimeout(() => this.handoff_tools(), TOOL_HANDOFF_MS);
    this.handoff_timer.unref();
  }
  /** Pi 仍在执行工具时先回复 MCP，待原请求结束后再向同一会话发送真实结果。 */
  private handoff_tools() {
    clearTimeout(this.tool_timer);
    clearTimeout(this.handoff_timer);
    this.handoff_timer = undefined;
    if (this.writer || !this.pending.size || this.controller.signal.aborted) return;
    const calls = [...this.pending.values()]
      .filter((entry) => entry.sent)
      .map((entry) => entry.call);
    const { promise: settled, resolve: settle } = Promise.withResolvers<boolean>();
    this.handoff = { calls, delivery: this.prompt!.delivery, settled, settle };
    for (const entry of this.pending.values()) entry.reply.resolve(TOOL_HANDOFF_ACK);
    this.pending.clear();
    this.lease?.client.tool_wait(this.session, false);
  }
  /** 先发布当前工具，再用同一个回环地址建立 ACP 会话。 */
  private async initialize() {
    const signal = this.controller.signal;
    if (this.session) {
      await this.lease!.client.close_session(this.session);
      this.session = "";
    }
    signal.throwIfAborted();
    if (!this.lease) {
      this.lease = await this.open(this.tools.length > 0, signal);
      if (this.warm)
        // 常驻暖会话不再按空闲回收，空闲或收束等待期间子进程意外退出时主动清理以免下轮撞错。
        void this.lease.client.process.exited.then(() => {
          if (!this.writer && !this.pending.size) void this.close().catch(this.report);
        });
    }
    if (this.tools.length && !this.bridge) {
      this.bridge = await open_mcp_bridge(this.tools, this.version, (call) => {
        if (signal.aborted) return Promise.reject(signal.reason);
        if (this.handoff || this.prompt?.replied) {
          // 已开始回复，新的调用不属于先前的队列。由 Pi 用原始工具记录重建会话。
          if (this.prompt?.replied) this.settle_deferred_turn(false);
          void this.close().catch(this.report);
          return Promise.resolve({
            content: [
              {
                type: "text",
                text: "Wait for the next user message with the pending tool results.",
              },
            ],
            isError: true,
          });
        }
        const reply = Promise.withResolvers<unknown>();
        this.lease?.client.tool_wait(this.session, true);
        this.pending.set(call.id, { call, reply, sent: false });
        clearTimeout(this.group);
        this.group = setTimeout(() => this.emit_tools(), CALL_GROUP_MS);
        return reply.promise;
      });
    }
    const session = await this.lease.client.new_session(
      this.bridge ? [this.bridge.descriptor] : [],
      signal,
      this.system,
    );
    this.session = session.sessionId;
  }
  /** 整批核对后再回复 MCP。一旦需要转交，后续调用也按原顺序一起投递。 */
  private resume_pending_tools(
    messages: ReplayMessage[],
    offset: number,
  ): boolean | Promise<boolean> {
    const prompt = this.prompt!;
    const resolved = [];
    const results = messages.slice(offset).filter((message) => message.role === "toolResult");
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue;
      const result = results.find((message) => message.toolCallId === id);
      if (!result) throw create_provider_error("Missing ACP tool result");
      resolved.push({ id, entry, result });
    }
    prompt.tool_context = messages; // 缺少 usage_update 时用回填后的完整上下文估算。
    const { blocks } = prompt.delivery;
    const defer =
      blocks.length > 0 || resolved.some(({ result }) => should_handoff_tool_result(result));
    // 原请求由先前的 `run` 等待，当前流必须等到确定是否需要冷回放才能退出。
    const deferred_turn = defer ? Promise.withResolvers<boolean>() : undefined;
    if (deferred_turn) this.deferred_turn = deferred_turn;
    for (const { id, entry, result } of resolved) {
      this.pending.delete(id);
      if (defer) {
        append_tool_result_blocks(blocks, result, entry.call);
        entry.reply.resolve(TOOL_HANDOFF_ACK);
      } else {
        entry.reply.resolve({
          content: result.content.flatMap((part) =>
            part.type === "text" ? [{ type: "text", text: part.text }] : [],
          ),
          isError: result.isError,
        });
      }
    }
    if (this.pending.size) this.emit_tools();
    else this.lease?.client.tool_wait(this.session, false);
    return deferred_turn ? deferred_turn.promise : true;
  }
  /** 在同一会话内连续生成。每次原请求结束后，将暂存的结果合成一次 `session/prompt`。 */
  private async run_prompt(
    messages: ReplayMessage[],
    offset: number,
    model: string,
    level: string,
    handoff?: ToolDelivery,
  ) {
    await (this.setup ??= this.initialize());
    const client = this.lease!.client;
    await client.select(this.session, model, level, this.controller.signal);
    this.level = level;
    let blocks = handoff
      ? limit_current_input(handoff.blocks).blocks
      : prompt_blocks(messages, offset);
    const total_usage = handoff?.usage ?? normalize_acp_usage({}); // 跨请求累计，超时转交也沿用同一份用量。
    for (;;) {
      const delivery: ToolDelivery = { blocks: [], usage: total_usage };
      const prompt: ActivePrompt = {
        delivery,
        response: client.prompt(this.session, blocks, this.controller.signal, (chunk) => {
          if (delivery.blocks.length) {
            // 同轮排队的工具仍可执行，原请求的过渡回复不进入 Pi 消息。
            if (!this.pending.size) prompt.replied = true;
            return;
          }
          this.writer?.chunk(chunk.type, chunk.text);
        }),
      };
      this.prompt = prompt;
      const { result, context_used } = await prompt.response;
      const reason = read_json_string(result["stopReason"]);
      if (reason !== "end_turn" && reason !== "stop" && reason !== "max_tokens")
        throw create_provider_error("Antigravity stopped: " + (reason || "unknown"));
      const current = this.writer;
      const usage = normalize_acp_usage(read_json_record(result["usage"]));
      total_usage.input += usage.input;
      total_usage.output += usage.output;
      total_usage.cacheRead += usage.cacheRead;
      total_usage.cacheWrite += usage.cacheWrite;
      total_usage.reasoning += usage.reasoning;
      if (!current) {
        if (!this.handoff) throw create_provider_error("ACP prompt ended before tool results");
        this.prompt = undefined;
        this.handoff.settle(true);
        return;
      }
      this.prompt = undefined;
      if (delivery.blocks.length) {
        this.settle_deferred_turn(true);
        blocks = limit_current_input(delivery.blocks).blocks;
        continue;
      }
      // 产品累计用量读取供应商分项，Pi 的压缩和界面上下文读数使用最后一轮的窗口占用。
      let totalTokens = context_used ?? usage.totalTokens;
      if (context_used === undefined && prompt.tool_context) {
        const before = prompt.tool_context.reduce(
          (tokens, message) => tokens + estimateMessageTokens(message),
          estimateTextTokens(this.system),
        );
        totalTokens = Math.max(1, before + estimateMessageTokens(current.message));
      }
      Object.assign(current.message.usage, { ...total_usage, totalTokens });
      this.consumed++;
      delete this.writer;
      this.detach();
      if (!this.warm) await this.close().catch(this.report);
      current.done(reason === "max_tokens" ? "length" : "stop");
      return;
    }
  }
  /** 优先恢复等待工具的请求。返回 `false` 时由外层重建会话，回放当前流的历史。 */
  async run(
    writer: Writer,
    messages: ReplayMessage[],
    model: string,
    level: string,
    system: string,
    replay: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.writer) throw create_provider_error("ACP session busy");
    // ACP 没有 DEFAULT 配置值；显式设档后只能重建会话来恢复服务端默认值。
    let reset = replay || (this.level !== undefined && this.level !== level && level === "DEFAULT");
    clearTimeout(this.tool_timer);
    clearTimeout(this.handoff_timer);
    this.handoff_timer = undefined;
    let delivery: ToolDelivery | undefined;
    if (!reset && this.handoff) {
      const { calls, delivery: batch } = this.handoff;
      this.handoff = undefined;
      if (append_handoff_results(batch.blocks, calls, messages.slice(this.consumed)))
        delivery = batch;
      else reset = true;
    }
    const offset = reset ? 0 : this.consumed;
    this.writer = writer;
    this.consumed = messages.length;
    const abort = () => {
      void this.close().catch(this.report);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.detach = () => signal?.removeEventListener("abort", abort);
    try {
      if (reset) {
        if (this.pending.size) throw create_provider_error("ACP tool continuation changed");
        this.handoff = undefined;
        this.system = system;
        delete this.setup;
      }
      if (this.pending.size) return await this.resume_pending_tools(messages, offset);
      await this.run_prompt(messages, offset, model, level, delivery);
      return true;
    } catch (error) {
      if (this.deferred_turn && !this.controller.signal.aborted && !signal?.aborted) {
        this.report(error);
        this.settle_deferred_turn(false);
      } else if (this.writer) {
        this.writer.fail(error, this.controller.signal.aborted || !!signal?.aborted);
      } else if (!this.controller.signal.aborted) {
        // 开始转交后，Pi 仍能完成排队工具并回放整批结果。普通直返工具仍须收到原请求错误。
        if (!this.handoff && !this.prompt?.delivery.blocks.length)
          this.fail_continuation([...this.pending.keys()], error);
        this.report(error);
      }
      await this.close();
      return true;
    }
  }
  /** 先取消生成并唤醒挂起工具，再等待正在创建或使用的资源退出。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      clearTimeout(this.tool_timer);
      clearTimeout(this.handoff_timer);
      this.handoff_timer = undefined;
      clearTimeout(this.group);
      this.detach();
      this.controller.abort();
      this.handoff?.settle(false);
      this.handoff = undefined;
      this.writer?.fail(this.controller.signal.reason, true);
      this.settle_deferred_turn(true);
      for (const entry of this.pending.values())
        entry.reply.resolve({ content: [{ type: "text", text: "Cancelled" }], isError: true });
      this.pending.clear();
      await Promise.allSettled([this.setup, this.prompt?.response]); // 等待会话创建和生成退出后再释放进程。
      // 独占进程退出即释放整个会话，普通会话须先交还服务端槽位。
      if (this.session && !this.tools.length)
        await this.lease?.client.close_session(this.session).catch(this.report);
      for (const result of await Promise.allSettled([
        this.lease?.release(),
        this.bridge?.close(),
      ])) {
        if (result.status === "rejected") this.report(result.reason);
      }
    })().finally(this.remove);
    return this.closing;
  }
}

/** 同一 SDK 分支只增量发送消息，工程重开或上下文改写后重建 ACP 会话。 */
export class AcpStreams {
  private readonly bindings = new Map<string | symbol, Binding>(); // 带工具的流按对话登记，无工具流各自登记。
  private disposed = false; // 服务关闭标记，阻止释放后新建流
  private readonly failed_tools = new Map<
    string,
    { ids: string[]; identity: string; boundary: symbol; error: unknown }
  >(); // 工具执行期间 ACP 异常退出时暂存错误，待对应回填时抛出

  /** 注入客户端租约入口、应用版本读取器与非致命错误上报器。 */
  constructor(
    private readonly open: OpenClient,
    private readonly version: () => string,
    private readonly report: (error: unknown) => void,
  ) {}
  /** 只有系统指令、工具声明和旧历史都匹配时才能发送增量。 */
  stream(
    level: string,
    chat_id: string,
    read_boundary: () => symbol,
  ): ProviderStreams["streamSimple"] {
    return (model, context, options) => {
      const writer = new Writer(model);
      void (async () => {
        const system = getCurrentSystemPrompt(context.messages);
        const tools = getCurrentTools(context.messages);
        const warm = !!options?.sessionId && options.cacheRetention !== "none" && tools.length > 0;
        const key = tools.length ? chat_id : Symbol();
        const messages = context.messages.filter((m) => m.role !== "system");
        const identity = tools.length ? JSON.stringify([options?.sessionId, warm, tools]) : "";
        const boundary = read_boundary();
        for (;;) {
          options?.signal?.throwIfAborted();
          if (this.disposed) throw create_provider_error("ACP service closed");
          const failed = tools.length ? this.failed_tools.get(chat_id) : undefined;
          if (failed) {
            this.failed_tools.delete(chat_id);
            const last_reply = messages.findLast((message) => message.role === "assistant");
            if (
              failed.identity === identity &&
              failed.boundary === boundary &&
              last_reply?.content.some(
                (block) => block.type === "toolCall" && failed.ids.includes(block.id),
              )
            )
              throw failed.error;
          }
          let binding = this.bindings.get(key);
          const replay = !!binding && !binding.matches(system, messages);
          if (
            binding &&
            (binding.closing ||
              binding.identity !== identity ||
              binding.boundary !== boundary ||
              (!binding.idle && replay))
          ) {
            await binding.close();
            continue;
          }
          if (binding && !replay && !(await binding.wait_handoff(options?.signal))) {
            await binding.close();
            continue;
          }
          if (!binding) {
            binding = new Binding(
              identity,
              boundary,
              system,
              tools,
              warm,
              chat_id,
              this.open,
              this.version(),
              () => this.bindings.delete(key),
              (ids, error) => {
                // 进程立即释放，错误留给本次工具回填；重置或关闭工程也会将其清除。
                this.failed_tools.set(chat_id, { ids, identity, boundary, error });
              },
              this.report,
            );
            // 同步登记后再启动生成。同键请求等待旧绑定自行摘除后才会建立新绑定。
            this.bindings.set(key, binding);
          }
          if (await binding.run(writer, messages, model.id, level, system, replay, options?.signal))
            return;
          await binding.close();
        }
      })().catch((error: unknown) => writer.fail(error, !!options?.signal?.aborted));
      return writer.stream;
    };
  }
  /** 等待指定对话的暖会话和临时摘要收尾。 */
  async close_session(chat_id: string) {
    this.failed_tools.delete(chat_id);
    await this.close_bindings(
      [...this.bindings.values()].filter((binding) => binding.chat_id === chat_id),
    );
  }
  /** 关闭服务时排空全部暖会话和在途绑定。 */
  async dispose() {
    this.disposed = true;
    this.failed_tools.clear();
    await this.close_bindings([...this.bindings.values()]);
  }
  /** 并行关闭指定会话，并在全部资源释放后汇总失败。 */
  private async close_bindings(bindings: Binding[]) {
    for (const result of await Promise.allSettled(bindings.map((binding) => binding.close()))) {
      if (result.status === "rejected") this.report(result.reason);
    }
  }
}
