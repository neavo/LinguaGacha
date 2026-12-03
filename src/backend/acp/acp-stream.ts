import { randomUUID } from "node:crypto";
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
import { read_json_record } from "../../domain/json";
import { create_provider_error } from "../network/provider-error";
import {
  AcpClient,
  neutralize_slash_commands,
  normalize_acp_usage,
  to_acp_prompt_blocks,
  type AcpPromptResult,
} from "./acp-client";
import { open_mcp_bridge } from "./acp-mcp-bridge";

const WARM_LIMIT = 4; // 暖会话独占 agy 进程，槽位上限约束后台资源。
const TOOL_WAIT_MS = 3_600_000; // 回收长时间等待 Pi 回填工具结果的会话。
// ACP 的 tools/call 没有批次边界；短暂防抖聚合常规并发调用，迟到项由续跑阶段再次交付。
const CALL_GROUP_MS = 50;
// agy 1.5.21 在 191,582 UTF-8 字节处静默截断 prompt，给协议封装留出余量。
const REPLAY_MAX_BYTES = 160 * 1024;
const REPLAY_MESSAGE_MAX_BYTES = 12 * 1024; // 为相邻消息留空间，尤其是工具调用和结果。
const REPLAY_SUMMARY_SHARE = 0.25; // 摘要保留全局目标，近期消息仍拥有大部分预算。
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n"; // Pi Durable 以用户消息载入压缩摘要。
const HISTORY_START = "<conversation_history>";
const HISTORY_END = "</conversation_history>";
const HISTORY_GAP = "[... earlier messages omitted ...]";
const MESSAGE_GAP = "\n[... text omitted ...]\n";

type ReplayMessage = Exclude<Message, { role: "system" }>;

/** 裁剪点跳过 UTF-8 续字节，保留完整字符；工具输出同时保留头尾。 */
function truncate_utf8(text: string, max_bytes: number, mode: "tail" | "middle") {
  const bytes = Buffer.from(text);
  if (bytes.length <= max_bytes) return text;
  const available = max_bytes - Buffer.byteLength(MESSAGE_GAP);
  if (available <= 0) return "";

  let head = mode === "middle" ? Math.ceil(available / 2) : available;
  let tail = bytes.length - (available - head);
  while (head > 0 && (bytes[head]! & 0xc0) === 0x80) head--;
  while (tail < bytes.length && (bytes[tail]! & 0xc0) === 0x80) tail++;
  return bytes.toString("utf8", 0, head) + MESSAGE_GAP + bytes.toString("utf8", tail);
}

/** 历史只转录正文和工具参数，图片用占位符，供应商内部字段留在 SDK。 */
function replay_message(message: ReplayMessage) {
  const label =
    message.role === "toolResult"
      ? `[Tool result: ${message.toolName}${message.isError ? " (error)" : ""}]`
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
            if (part.type === "toolCall")
              return [`[Tool call: ${part.name}(${JSON.stringify(part.arguments)})]`];
            return [];
          })
          .join("\n");
  // 对话内容可能引用同名标签，只有回放包裹标记划分历史边界。
  const body = neutralize_slash_commands(text).replace(
    /<\/?conversation_history>/gu,
    (tag) => `&lt;${tag.slice(1, -1)}&gt;`,
  );
  return `${label}\n${body}`;
}

/** 冷启动先给当前请求留足字节，再装入摘要和连续的最近历史。 */
function prompt_blocks(transcript: ReplayMessage[], offset: number) {
  const messages = offset ? transcript.slice(offset) : transcript;
  if ((offset > 0 || messages.length === 1) && messages.every((m) => m.role === "user"))
    return messages.flatMap((m) => to_acp_prompt_blocks(m.content));

  const last = messages.at(-1);
  const user = last?.role === "user" ? last : undefined;
  const current = user ? to_acp_prompt_blocks(user.content) : [];
  const instruction = user
    ? "Use the history as reference. Respond to the latest user message below."
    : last?.role === "toolResult"
      ? "Continue from the tool results above. The tool calls have already run."
      : "";
  const history = user ? messages.slice(0, -1) : messages;
  if (!history.length) return current;
  // 图片以独立的 ACP image 块发送，历史预算只与回放文本共用。
  const current_bytes = current.reduce(
    (bytes, block) => bytes + Buffer.byteLength(block.text ?? ""),
    0,
  );
  let remaining =
    REPLAY_MAX_BYTES -
    current_bytes -
    Buffer.byteLength([HISTORY_START, HISTORY_GAP, HISTORY_END].join("\n")) -
    Buffer.byteLength(instruction);
  if (remaining <= 0) return current;

  const first = history[0];
  const summary =
    first?.role === "user" && contentText(first.content).startsWith(SUMMARY_PREFIX)
      ? truncate_utf8(replay_message(first), Math.floor(remaining * REPLAY_SUMMARY_SHARE), "tail")
      : "";
  if (summary) remaining -= Buffer.byteLength(summary) + 1;

  const recent: string[] = [];
  const start = summary ? 1 : 0; // 摘要已单独纳入，倒序扫描时跳过。
  for (let i = history.length - 1; i >= start; i--) {
    const message = history[i]!;
    const text = truncate_utf8(
      replay_message(message),
      REPLAY_MESSAGE_MAX_BYTES,
      message.role === "toolResult" ? "middle" : "tail",
    );
    const bytes = Buffer.byteLength(text) + 1;
    if (bytes > remaining) break;
    recent.push(text);
    remaining -= bytes;
  }
  if (!summary && !recent.length && user) return current;
  const replay = [
    HISTORY_START,
    summary,
    start + recent.length < history.length ? HISTORY_GAP : "",
    ...recent.reverse(),
    HISTORY_END,
  ]
    .filter(Boolean)
    .join("\n");
  return [
    { type: "text", text: replay },
    ...(instruction ? [{ type: "text", text: instruction }] : []),
    ...current,
  ];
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
    this.message.errorMessage = error instanceof Error ? error.message : String(error);
    this.stream.push({ type: "error", reason, error: this.message });
  }
}

type OpenClient = (
  isolated: boolean,
  signal: AbortSignal,
) => Promise<{ client: AcpClient; release: () => Promise<void> }>;
type ActivePrompt = { response: Promise<AcpPromptResult>; tool_context?: ReplayMessage[] };
/** 一个 ACP 会话可跨多次 Pi 流调用；工具结果必须恢复原来的 prompt。 */
class Binding {
  readonly controller = new AbortController();
  private lease?: Awaited<ReturnType<OpenClient>>;
  private bridge?: Awaited<ReturnType<typeof open_mcp_bridge>>;
  private session = "";
  private prompt: ActivePrompt | undefined;
  private level?: string; // 显式档位切回 DEFAULT 需要重建会话。
  private setup?: Promise<void>;
  private tool_timer?: NodeJS.Timeout; // 仅在已交还 writer、等待外部工具时启动。
  private group?: NodeJS.Timeout;
  private writer?: Writer;
  private consumed = 0; // ACP 已接收的消息数，包含已交付的助手回复。
  private detach = () => {};
  private pending = new Map<
    string,
    { call: ToolCall; reply: ReturnType<typeof Promise.withResolvers<unknown>>; sent: boolean }
  >();
  closing?: Promise<void>;
  /** 等待工具回填的绑定仍占用槽位。 */
  get idle() {
    return !this.writer && !this.pending.size;
  }
  /** 绑定固定的分支、工具声明和资源回收入口。 */
  constructor(
    readonly identity: string,
    readonly boundary: symbol,
    private system: string,
    private readonly tools: Tool[],
    readonly warm: boolean,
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
    this.tool_timer = setTimeout(() => {
      void this.close().catch(this.report);
    }, TOOL_WAIT_MS);
    this.tool_timer.unref();
  }
  /** 先发布当前工具，再用同一个回环地址建立 ACP 会话。 */
  private async initialize() {
    const signal = this.controller.signal;
    if (this.session) {
      await this.lease!.client.close_session(this.session);
      this.session = "";
    }
    signal.throwIfAborted();
    this.lease ??= await this.open(this.tools.length > 0, signal);
    if (this.tools.length && !this.bridge) {
      this.bridge = await open_mcp_bridge(this.tools, this.version, (call) => {
        if (signal.aborted) return Promise.reject(signal.reason);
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
  /** 将 Pi 带回的工具结果按已交付批次送回仍在运行的 ACP prompt。 */
  private resume_pending_tools(messages: ReplayMessage[], offset: number) {
    if (!this.pending.size) return false;
    const resolved = [];
    const results = messages.slice(offset).filter((message) => message.role === "toolResult");
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue;
      const result = results.find((message) => message.toolCallId === id);
      if (!result) throw create_provider_error("Missing ACP tool result");
      resolved.push({ id, entry, result });
    }
    this.prompt!.tool_context = messages; // 缺少 usage_update 时用回填后的完整上下文估算。
    for (const { id, entry, result } of resolved) {
      this.pending.delete(id);
      entry.reply.resolve({
        content: result.content.map((part) =>
          part.type === "image"
            ? { type: "image", data: part.data, mimeType: part.mimeType }
            : { type: "text", text: part.text },
        ),
        isError: result.isError,
      });
    }
    if (this.pending.size) this.emit_tools();
    else this.lease?.client.tool_wait(this.session, false);
    return true;
  }
  /** 创建或复用会话，执行一轮生成并交付正常终态。 */
  private async run_prompt(
    messages: ReplayMessage[],
    offset: number,
    model: string,
    level: string,
  ) {
    await (this.setup ??= this.initialize());
    const client = this.lease!.client;
    await client.select(this.session, model, level, this.controller.signal);
    this.level = level;
    const prompt: ActivePrompt = {
      response: client.prompt(
        this.session,
        prompt_blocks(messages, offset),
        this.controller.signal,
        (chunk) => this.writer?.chunk(chunk.type, chunk.text),
      ),
    };
    this.prompt = prompt;
    const { result, context_used } = await prompt.response;
    this.prompt = undefined;
    const current = this.writer;
    if (!current) throw create_provider_error("ACP prompt ended before tool results");
    const usage = normalize_acp_usage(read_json_record(result["usage"]));
    // 产品累计用量读取供应商分项，Pi 的压缩和界面上下文读数使用 totalTokens。
    let totalTokens = context_used ?? usage.totalTokens;
    if (context_used === undefined && prompt.tool_context) {
      const before = prompt.tool_context.reduce(
        (tokens, message) => tokens + estimateMessageTokens(message),
        estimateTextTokens(this.system),
      );
      totalTokens = Math.max(1, before + estimateMessageTokens(current.message));
    }
    Object.assign(current.message.usage, { ...usage, totalTokens });
    const reason = result["stopReason"];
    if (reason !== "end_turn" && reason !== "max_tokens")
      throw create_provider_error("Antigravity stopped: " + String(reason));
    this.consumed++;
    delete this.writer;
    this.detach();
    if (!this.warm) await this.close().catch(this.report);
    current.done(reason === "max_tokens" ? "length" : "stop");
  }
  /** 存在待回填工具时续跑原 prompt，否则只发送未进入服务端的消息。 */
  async run(
    writer: Writer,
    messages: ReplayMessage[],
    model: string,
    level: string,
    system: string,
    replay: boolean,
    signal?: AbortSignal,
  ) {
    if (this.writer) throw create_provider_error("ACP session busy");
    // ACP 没有 DEFAULT 配置值；显式设档后只能重建会话来恢复服务端默认值。
    const reset =
      replay || (this.level !== undefined && this.level !== level && level === "DEFAULT");
    const offset = reset ? 0 : this.consumed;
    clearTimeout(this.tool_timer);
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
        this.system = system;
        delete this.setup;
      }
      if (this.resume_pending_tools(messages, offset)) return;
      await this.run_prompt(messages, offset, model, level);
    } catch (error) {
      if (this.writer) this.writer.fail(error, this.controller.signal.aborted || !!signal?.aborted);
      else if (!this.controller.signal.aborted) {
        this.fail_continuation([...this.pending.keys()], error);
        this.report(error);
      }
      await this.close();
    }
  }
  /** 先取消生成并唤醒挂起工具，再等待正在创建或使用的资源退出。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      clearTimeout(this.tool_timer);
      clearTimeout(this.group);
      this.detach();
      this.controller.abort();
      this.writer?.fail(this.controller.signal.reason, true);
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
  private bindings = new Map<string, Binding>();
  private disposed = false;
  private readonly failed_tools = new Map<
    string,
    { ids: string[]; identity: string; boundary: symbol; error: unknown }
  >();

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
        const system = getCurrentSystemPrompt(context.messages),
          tools = getCurrentTools(context.messages);
        const warm = !!options?.sessionId && options.cacheRetention !== "none" && tools.length > 0;
        const key = tools.length ? chat_id : randomUUID();
        const messages = context.messages.filter((m) => m.role !== "system");
        const identity = tools.length ? JSON.stringify([options?.sessionId, warm, tools]) : "";
        const boundary = read_boundary();
        let binding: Binding | undefined;
        let replay = false;
        for (;;) {
          options?.signal?.throwIfAborted();
          if (this.disposed) throw create_provider_error("ACP service closed");
          const failed = this.failed_tools.get(key);
          if (failed) {
            this.failed_tools.delete(key);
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
          binding = this.bindings.get(key);
          if (binding?.closing) {
            await binding.closing;
            continue;
          }
          replay = !!binding && !binding.matches(system, messages);
          if (
            binding &&
            (binding.identity !== identity ||
              binding.boundary !== boundary ||
              (!binding.idle && replay))
          ) {
            await binding.close();
            continue;
          }
          if (!binding) {
            // 槽位在 close 完成前仍登记在表。每次等待后重新选取，登记和占用同步完成。
            if (warm && [...this.bindings.values()].filter((b) => b.warm).length >= WARM_LIMIT) {
              const idle = [...this.bindings.values()].find((b) => b.warm && (b.closing || b.idle));
              if (!idle) throw create_provider_error("All ACP conversation slots are busy");
              await idle.close();
              continue;
            }

            binding = new Binding(
              identity,
              boundary,
              system,
              tools,
              warm,
              chat_id,
              this.open,
              this.version(),
              () => {
                if (this.bindings.get(key) === binding) this.bindings.delete(key);
              },
              (ids, error) => {
                // 进程立即释放，错误留给本次工具回填；重置或关闭工程也会将其清除。
                this.failed_tools.set(key, { ids, identity, boundary, error });
              },
              this.report,
            );
          }
          break;
        }
        this.bindings.delete(key); // Map 的迭代顺序用于优先回收最久未用的空闲对话。
        this.bindings.set(key, binding);
        await binding.run(writer, messages, model.id, level, system, replay, options?.signal);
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
