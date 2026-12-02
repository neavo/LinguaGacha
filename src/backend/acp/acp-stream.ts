import { hash, randomUUID } from "node:crypto";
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
import { read_json_record as record } from "../../domain/json";
import { create_provider_error } from "../network/provider-error";
import { AcpClient, neutralize_slash_commands, read_acp_usage } from "./acp-client";
import { open_mcp_bridge } from "./acp-mcp-bridge";

const WARM_LIMIT = 4;
const IDLE_MS = 300_000;
const TOOL_WAIT_MS = 3_600_000;
const CALL_GROUP_MS = 50;

/** 冷启动重放可见历史；最新用户输入保留原始图片块。 */
function prompt_blocks(messages: Message[]) {
  const blocks: object[] = [];
  for (const [index, message] of messages.entries()) {
    const content =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
    if (message.role === "user" && index === messages.length - 1) {
      for (const part of content) {
        if (part.type === "image")
          blocks.push({ type: "image", mimeType: part.mimeType, data: part.data });
        if (part.type === "text")
          blocks.push({ type: "text", text: neutralize_slash_commands(part.text) });
      }
    } else {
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
/** 前缀只比较对话事实。消息可能被原地修订，摘要不会保留图片或整份历史。 */
function message_fingerprint(message: Message): string {
  const result =
    message.role === "toolResult" ? [message.toolCallId, message.toolName, message.isError] : null;
  return hash("sha256", JSON.stringify([message.role, message.content, result]));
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
        ...read_acp_usage(null),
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
  tool(call: ToolCall) {
    this.finish_block();
    const partial = this.message,
      contentIndex = partial.content.length;
    partial.content.push(call);
    this.stream.push({ type: "toolcall_start", contentIndex, partial });
    this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial });
  }
  done(reason: "stop" | "toolUse" | "length") {
    if (this.ended) return;
    this.ended = true;
    this.finish_block();
    this.message.stopReason = reason;
    this.stream.push({ type: "done", reason, message: this.message });
  }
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
  private client?: AcpClient;
  private release?: () => Promise<void>;
  private bridge?: Awaited<ReturnType<typeof open_mcp_bridge>>;
  private session = "";
  private prompt: Promise<unknown> | undefined;
  private level?: string; // 显式档位切回 DEFAULT 需要重建会话。
  private setup?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private group?: NodeJS.Timeout;
  private writer?: Writer;
  private history: string[] = []; // 每个已接收消息只保留摘要。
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
    private system: string,
    private readonly tools: Tool[],
    readonly warm: boolean,
    readonly chat_id: string,
    private readonly open: OpenClient,
    private readonly version: string,
    private readonly remove: () => void,
    private readonly report: (error: unknown) => void,
  ) {}

  /** 历史截短或任一旧消息改变时，服务端上下文需要重建。 */
  matches(system: string, history: readonly string[]): boolean {
    return (
      this.system === system &&
      this.history.length <= history.length &&
      this.history.every((entry, index) => entry === history[index])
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
    this.history.push(message_fingerprint(this.writer.message));
    this.writer.done("toolUse");
    delete this.writer;
    this.expire(TOOL_WAIT_MS);
  }
  /** 先发布当前工具，再用同一个回环地址建立 ACP 会话。 */
  private async initialize() {
    const signal = this.controller.signal;
    if (this.session) {
      await this.client!.close_session(this.session);
      this.session = "";
    }
    signal.throwIfAborted();
    if (!this.client) {
      const lease = await this.open(this.tools.length > 0, signal);
      this.client = lease.client;
      this.release = lease.release;
    }
    if (this.tools.length && !this.bridge) {
      this.bridge = await open_mcp_bridge(this.tools, this.version, (call) => {
        if (signal.aborted) return Promise.reject(signal.reason);
        const reply = Promise.withResolvers<unknown>();
        this.client?.tool_wait(this.session, true);
        this.pending.set(call.id, { call, reply, sent: false });
        clearTimeout(this.group);
        this.group = setTimeout(() => this.emit_tools(), CALL_GROUP_MS);
        return reply.promise;
      });
    }
    const session = await this.client.new_session(
      this.bridge ? [this.bridge.descriptor] : [],
      signal,
      this.system,
    );
    this.session = session.sessionId;
  }
  /** 存在待回填工具时续跑原 prompt，否则只发送未进入服务端的消息。 */
  async run(
    writer: Writer,
    messages: Message[],
    history: string[],
    model: string,
    level: string,
    system: string,
    replay: boolean,
    signal?: AbortSignal,
  ) {
    if (this.writer) throw create_provider_error("ACP session busy");
    const reset =
      replay || (this.level !== undefined && this.level !== level && level === "DEFAULT");
    const offset = reset ? 0 : this.history.length;
    clearTimeout(this.timer);
    this.detach();
    this.writer = writer;
    this.history = history;
    const abort = () => {
      void this.close().catch(this.report);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.detach = () => signal?.removeEventListener("abort", abort);
    try {
      signal?.throwIfAborted();
      if (reset) {
        if (this.pending.size) throw create_provider_error("ACP tool continuation changed");
        this.system = system;
        delete this.setup;
      }
      if (this.pending.size) {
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
        else this.client?.tool_wait(this.session, false);
        return;
      }
      await (this.setup ??= this.initialize());
      const client = this.client!;
      await client.select(this.session, model, level, this.controller.signal);
      this.level = level;
      const prompt = client.prompt(
        this.session,
        prompt_blocks(messages.slice(offset)),
        this.controller.signal,
        (update) => {
          const text = record(update["content"])["text"];
          if (typeof text !== "string") return;
          if (update["sessionUpdate"] === "agent_thought_chunk")
            this.writer?.chunk("thinking", text);
          if (update["sessionUpdate"] === "agent_message_chunk") this.writer?.chunk("text", text);
        },
      );
      this.prompt = prompt;
      const response = await prompt;
      this.prompt = undefined;
      const current = this.writer;
      if (!current) return;
      Object.assign(current.message.usage, read_acp_usage(response["usage"]));
      const reason = response["stopReason"];
      if (reason !== "end_turn" && reason !== "max_tokens")
        throw create_provider_error("Antigravity stopped: " + String(reason));
      if (this.warm) this.history.push(message_fingerprint(current.message));
      delete this.writer;
      this.detach();
      if (this.warm) this.expire(IDLE_MS);
      else await this.close().catch(this.report);
      current.done(reason === "max_tokens" ? "length" : "stop");
    } catch (error) {
      (this.writer ?? writer).fail(error, this.controller.signal.aborted || !!signal?.aborted);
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
      await Promise.allSettled([this.setup, this.prompt]); // 创建中的资源也必须等到可关闭。
      try {
        if (this.session) await this.client?.close_session(this.session);
      } finally {
        await Promise.all([this.release?.(), this.bridge?.close()]);
      }
    })().finally(this.remove);
    return this.closing;
  }
}

/** 每个工程对话独占暖会话；摘要只在当前调用期间保留。 */
export class AcpStreams {
  private bindings = new Map<string, Binding>();
  private disposed = false;

  constructor(
    private readonly open: OpenClient,
    private readonly version: () => string,
    private readonly report: (error: unknown) => void,
  ) {}
  /** 只有系统指令、工具声明和旧历史都匹配时才能发送增量。 */
  stream(level: string, chat_id: string): ProviderStreams["streamSimple"] {
    return (model, context, options) => {
      const writer = new Writer(model);
      void (async () => {
        const system = getCurrentSystemPrompt(context.messages),
          tools = getCurrentTools(context.messages);
        const warm = !!options?.sessionId && options.cacheRetention !== "none" && tools.length > 0;
        const key = tools.length ? chat_id : randomUUID();
        const messages = context.messages.filter((m) => m.role !== "system");
        const identity = tools.length ? JSON.stringify([options?.sessionId, tools]) : "";
        const history = tools.length ? messages.map(message_fingerprint) : [];
        let binding: Binding | undefined;
        let replay = false;
        for (;;) {
          if (this.disposed) throw create_provider_error("ACP service closed");
          binding = this.bindings.get(key);
          if (binding?.closing) {
            await binding.closing;
            continue;
          }
          replay = !!binding && !binding.matches(system, history);
          if (binding && (binding.identity !== identity || (!binding.idle && replay))) {
            await binding.close();
            continue;
          }
          if (!binding) {
            if (warm && [...this.bindings.values()].filter((b) => b.warm).length >= WARM_LIMIT) {
              const idle = [...this.bindings.values()].find((b) => b.warm && (b.closing || b.idle));
              if (!idle) throw create_provider_error("All ACP conversation slots are busy");
              await idle.close();
              continue;
            }

            binding = new Binding(
              identity,
              system,
              tools,
              warm,
              chat_id,
              this.open,
              this.version(),
              () => {
                this.bindings.delete(key);
              },
              this.report,
            );
          }
          break;
        }
        this.bindings.delete(key); // Map 的迭代顺序用于优先回收最久未用的空闲对话。
        this.bindings.set(key, binding);
        await binding.run(
          writer,
          messages,
          history,
          model.id,
          level,
          system,
          replay,
          options?.signal,
        );
      })().catch((error: unknown) => writer.fail(error, !!options?.signal?.aborted));
      return writer.stream;
    };
  }
  /** 工程重置和关闭需等待它拥有的暖会话与临时摘要。 */
  async close_session(chat_id: string) {
    const active = [...this.bindings.values()]
      .filter((binding) => binding.chat_id === chat_id)
      .map((binding) => binding.close());
    await Promise.all(active);
  }
  async dispose() {
    this.disposed = true;
    await Promise.all([...this.bindings.values()].map((binding) => binding.close()));
  }
}
