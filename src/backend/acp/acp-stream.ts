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
import { read_json_record } from "../../domain/json";
import { create_provider_error } from "../network/provider-error";
import {
  AcpClient,
  neutralize_slash_commands,
  normalize_acp_usage,
  to_acp_prompt_blocks,
} from "./acp-client";
import { open_mcp_bridge } from "./acp-mcp-bridge";

const WARM_LIMIT = 4;
const IDLE_MS = 300_000;
const TOOL_WAIT_MS = 3_600_000;
// ACP 的 tools/call 没有批次边界；短暂防抖聚合常规并发调用，迟到项由续跑阶段再次交付。
const CALL_GROUP_MS = 50;

/** 冷启动仅为最新用户输入保留原始图片，历史图片降级以免撑爆帧上限与内存。 */
function prompt_blocks(messages: Message[]) {
  const blocks: object[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "user" && index === messages.length - 1) {
      blocks.push(...to_acp_prompt_blocks(message.content));
    } else {
      const content =
        typeof message.content === "string"
          ? [{ type: "text" as const, text: message.content }]
          : message.content;
      const text = content
        .map((part) =>
          part.type === "image"
            ? "[image]"
            : part.type === "text"
              ? part.text
              : part.type === "toolCall"
                ? JSON.stringify(part)
                : "",
        )
        .join("\n");
      blocks.push({
        type: "text",
        text:
          (message.role === "toolResult"
            ? message.toolName +
              " (" +
              message.toolCallId +
              ") " +
              (message.isError ? "error" : "result")
            : message.role) +
          "\n" +
          neutralize_slash_commands(text),
      });
    }
  }
  return blocks;
}
/** 将生成块和挂起的工具调用写入同一条 Pi 助手消息。 */
class Writer {
  readonly stream = createAssistantMessageEventStream();
  readonly message: AssistantMessage;
  ended = false;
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
/** 一个 ACP 会话可跨多次 Pi 流调用；工具结果必须恢复原来的 prompt。 */
class Binding {
  readonly controller = new AbortController();
  private lease?: Awaited<ReturnType<OpenClient>>;
  private bridge?: Awaited<ReturnType<typeof open_mcp_bridge>>;
  private session = "";
  private prompt: Promise<unknown> | undefined;
  private level?: string; // 显式档位切回 DEFAULT 需要重建会话。
  private setup?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private group?: NodeJS.Timeout;
  private writer?: Writer;
  private consumed = 0; // ACP 已接收的消息数，包含已交付的助手回复。
  private detach = () => {};
  private pending = new Map<
    string,
    { call: ToolCall; reply: ReturnType<typeof Promise.withResolvers<unknown>>; sent: boolean }
  >();
  closing?: Promise<void>;
  get idle() {
    return !this.writer && !this.pending.size && !this.closing;
  }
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

  matches(system: string, messages: Message[]): boolean {
    // 在途重入由 run 拒绝。已结束的流必须在 SDK 前缀中找得到刚交付的助手回复。
    return (
      this.system === system &&
      this.consumed <= messages.length &&
      (this.writer !== undefined ||
        this.consumed === 0 ||
        messages[this.consumed - 1]?.role === "assistant")
    );
  }
  /** 暖会话和待回填工具使用各自的回收时限。 */
  private expire(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.close().catch(this.report);
    }, ms);
    this.timer.unref();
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
    this.expire(TOOL_WAIT_MS);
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
  private resume_pending_tools(messages: Message[], offset: number) {
    if (!this.pending.size) return false;
    const resolved = [];
    const results = messages.slice(offset).filter((message) => message.role === "toolResult");
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue;
      const result = results.find((message) => message.toolCallId === id);
      if (!result) throw create_provider_error("Missing ACP tool result");
      resolved.push({ id, entry, result });
    }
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
  private async run_prompt(messages: Message[], offset: number, model: string, level: string) {
    await (this.setup ??= this.initialize());
    const client = this.lease!.client;
    await client.select(this.session, model, level, this.controller.signal);
    this.level = level;
    const prompt = client.prompt(
      this.session,
      prompt_blocks(messages.slice(offset)),
      this.controller.signal,
      (chunk) => this.writer?.chunk(chunk.type, chunk.text),
    );
    this.prompt = prompt;
    const response = await prompt;
    this.prompt = undefined;
    const current = this.writer;
    if (!current) throw create_provider_error("ACP prompt ended before tool results");
    Object.assign(current.message.usage, normalize_acp_usage(read_json_record(response["usage"])));
    const reason = response["stopReason"];
    if (reason !== "end_turn" && reason !== "max_tokens")
      throw create_provider_error("Antigravity stopped: " + String(reason));
    this.consumed++;
    delete this.writer;
    this.detach();
    if (this.warm) this.expire(IDLE_MS);
    else await this.close().catch(this.report);
    current.done(reason === "max_tokens" ? "length" : "stop");
  }
  /** 存在待回填工具时续跑原 prompt，否则只发送未进入服务端的消息。 */
  async run(
    writer: Writer,
    messages: Message[],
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
    clearTimeout(this.timer);
    this.detach();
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
      clearTimeout(this.timer);
      clearTimeout(this.group);
      this.detach();
      this.controller.abort();
      this.writer?.fail(this.controller.signal.reason, true);
      for (const entry of this.pending.values())
        entry.reply.resolve({ content: [{ type: "text", text: "Cancelled" }], isError: true });
      this.pending.clear();
      await Promise.allSettled([this.setup, this.prompt]); // 等待会话创建和生成退出后再释放进程。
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
  /** 工程重置和关闭需等待它拥有的暖会话与临时摘要。 */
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
