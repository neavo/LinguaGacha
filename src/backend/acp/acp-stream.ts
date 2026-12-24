import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type Api,
  type ToolCall,
  type Tool,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { read_json_string } from "../../domain/json";
import { AppError } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import type { AcpMcpServerConfig } from "./acp-process";
import {
  AcpClient,
  AcpSteerRejectedError,
  add_acp_usage,
  normalize_acp_usage,
  type AcpPromptHandle,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpUsageTotals,
} from "./acp-client";
import { open_mcp_bridge, type AcpMcpBridge } from "./acp-mcp-bridge";
import {
  build_prompt_blocks,
  build_steer_blocks,
  mcp_result,
  should_steer_tool_result,
  type ReplayMessage,
  type ToolResultMessage,
} from "./acp-prompt";

const CANCELLED_MCP_RESULT = {
  content: [{ type: "text", text: "Cancelled" }],
  isError: true,
} as const;
const TOOLS_LIST_TIMEOUT_MS = 2_000; // 首次建会话后等待独占进程读取本桥工具声明的上限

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
  private ended = false;
  readonly usage = {
    ...normalize_acp_usage({}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }; // 冷恢复沿用同一写入器，保留被拒请求的用量。

  /** 在首个文本或工具事件前发布临时助手消息。 */
  constructor(model: Model<Api>) {
    this.message = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      timestamp: Date.now(),
      usage: this.usage,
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
  mcp: AcpMcpServerConfig | undefined,
  signal: AbortSignal,
) => Promise<{ client: AcpClient; release: () => Promise<void> }>;

/** 每次 Pi 流只交付一条助手消息。只有明确拒绝尚未公开的追加时才复用写入器。 */
type Turn = {
  writer: Writer;
  signal: AbortSignal | undefined;
  detach: () => void;
  finish: (recover?: ReadonlySet<string>) => void;
  steered?: ReadonlySet<string>; // 此次追加覆盖的工具，冷恢复时优先分配输入预算。
};

type PendingCall = {
  call: ToolCall;
  reply: ReturnType<typeof Promise.withResolvers<unknown>>;
};

/** 暖会话可跨多次 Pi 流。等待回填时，MCP 请求与 ACP 监听都留在原绑定上。 */
class Binding {
  private readonly controller = new AbortController();
  private lease?: Awaited<ReturnType<OpenClient>>;
  private bridge?: AcpMcpBridge;
  private session = "";
  private level?: string;
  private setup?: Promise<void>; // 关闭时等初始化交还刚取得的进程和工具桥。
  private prompt: AcpPromptHandle | undefined; // 一条逻辑请求可跨多次 Pi 回填。
  private turn: Turn | undefined; // 仅在当前 Pi 流可接收输出时存在。
  private consumed = 0; // 暖会话已接收的历史长度，含刚交付的助手消息。
  private tool_context: ReplayMessage[] | undefined; // 仅在缺少窗口读数时估算。

  // 同一队列的前 `sent` 项已交给 Pi，末尾为等待下一次交付的调用。
  private readonly pending: PendingCall[] = [];
  private sent = 0;
  // 工具执行期间没有 Pi 写入器。取消回执可能稍后到达，等关闭完成再读取用量。
  failure: { id: string; error: unknown; usage: Readonly<AcpUsageTotals> } | undefined;
  closing?: Promise<void>;

  /** 一个绑定固定对应对话、分支与工具集，关闭后不能再接收新调用。 */
  constructor(
    readonly identity: string,
    readonly boundary: symbol,
    private system: string,
    private readonly tools: Tool[],
    private readonly warm: boolean,
    readonly chat_id: string,
    readonly session_id: string | undefined,
    private readonly open: OpenClient,
    private readonly version: string,
    private readonly remove: () => void,
    private readonly report: (error: unknown) => void,
  ) {}

  /** 等待 Pi 工具期间没有写入器，但原逻辑请求仍在运行。 */
  get idle() {
    return !this.turn && !this.prompt && !this.closing;
  }

  /** 系统指令或已发送的历史前缀发生变化时，从提交记录重建会话。 */
  matches(system: string, messages: ReplayMessage[]): boolean {
    // 在途流的最后一条消息本来就可能是用户输入。重入由 run 拒绝，不能借重建中断它。
    return (
      this.turn !== undefined ||
      (this.system === system &&
        (this.consumed === 0 || messages[this.consumed - 1]?.role === "assistant"))
    );
  }

  /** 先撤销对当前流的所有权，迟到的断线或取消不能再次结算。 */
  private take_turn() {
    const turn = this.turn;
    this.turn = undefined;
    turn?.detach();
    return turn;
  }

  /** 按到达顺序交付未派发的调用，工具的串并行仍由 Pi 决定。 */
  private emit_tools() {
    const turn = this.take_turn()!;
    for (const { call } of this.pending.slice(this.sent)) turn.writer.tool(call);
    this.sent = this.pending.length;
    this.consumed++;
    turn.writer.done("toolUse");
    turn.finish();
  }

  /** 接受工具调用后，直到 Pi 提交真实结果才完成对应的 HTTP 响应。 */
  private handle_mcp_call(call: ToolCall, disconnected: AbortSignal): Promise<unknown> {
    if (this.controller.signal.aborted || disconnected.aborted || !this.prompt)
      return Promise.resolve(CANCELLED_MCP_RESULT);

    // 监听器与本次 HTTP 响应同寿命，正常完成后工具桥不会再发出断线信号。
    disconnected.addEventListener("abort", () => this.fail(disconnected.reason), { once: true });
    const reply = Promise.withResolvers<unknown>();
    this.pending.push({ call, reply });
    this.prompt.set_tool_wait(true);
    if (this.turn && this.sent === 0) this.emit_tools();
    return reply.promise;
  }

  /** 先建桥再启动独占进程。首次推理前必须实际读到本桥的工具声明。 */
  private async initialize() {
    const signal = this.controller.signal;
    if (this.session) {
      await this.lease!.client.close_session(this.session);
      this.session = "";
    }
    signal.throwIfAborted();
    if (this.tools.length && !this.bridge) {
      this.bridge = await open_mcp_bridge(this.tools, this.version, (call, disconnected) =>
        this.handle_mcp_call(call, disconnected),
      );
    }
    signal.throwIfAborted();
    if (!this.lease) {
      this.lease = await this.open(this.bridge?.config, signal);
      if (this.warm)
        void this.lease.client.process.exited.then(() => {
          if (this.idle) void this.close().catch(this.report);
        });
    }
    const session = await this.lease.client.new_session(signal, this.system);
    this.session = session.sessionId;
    await this.bridge?.wait_tools_listed(TOOLS_LIST_TIMEOUT_MS, signal);
  }

  /** 每条逻辑请求只监听一次终态。交接期间的旧回执由客户端消化。 */
  private start_prompt(blocks: AcpPromptBlock[]) {
    const handle = this.lease!.client.start_prompt(
      this.session,
      blocks,
      this.controller.signal,
      (chunk) => this.turn?.writer.chunk(chunk.type, chunk.text),
    );
    this.prompt = handle;
    void handle.done
      .then((result) => this.complete(handle, result))
      .catch((error: unknown) => this.fail(error));
  }

  /** 累计用量只结算一次，窗口使用最后一次有效读数或回填后的历史估算。 */
  private async complete(handle: AcpPromptHandle, result: AcpPromptResult) {
    if (this.controller.signal.aborted) return;
    if (this.pending.length || !this.turn)
      throw create_provider_error("ACP prompt ended with undelivered tool calls");
    const reason = read_json_string(result.result["stopReason"]);
    if (reason !== "end_turn" && reason !== "stop" && reason !== "max_tokens")
      throw create_provider_error("Antigravity stopped: " + (reason || "unknown"));

    const writer = this.turn.writer;
    add_acp_usage(writer.usage, handle.usage);
    writer.usage.totalTokens = result.context_used ?? result.last_total_tokens;
    if (result.context_used === undefined && this.tool_context) {
      const before = this.tool_context.reduce(
        (tokens, message) => tokens + estimateMessageTokens(message),
        estimateTextTokens(this.system),
      );
      writer.usage.totalTokens = Math.max(1, before + estimateMessageTokens(writer.message));
    }
    this.consumed++;
    this.tool_context = undefined;
    this.prompt = undefined;
    const turn = this.take_turn()!;
    if (!this.warm) await this.close();
    writer.done(reason === "max_tokens" ? "length" : "stop");
    turn.finish();
  }

  /** 交接失败和后台断线共用一个收尾入口。先保留已派发工具的结算，再决定能否恢复。 */
  private fail(error: unknown) {
    if (this.controller.signal.aborted) return;
    const turn = this.take_turn();
    const cause = error instanceof AcpSteerRejectedError ? error.cause : error;
    if (!turn) {
      // 此时工具仍由 Pi 执行。只向包含本次调用的后续流交付错误。
      const sent = this.pending[this.sent - 1];
      if (sent) this.failure = { id: sent.call.id, error: cause, usage: this.prompt!.usage };
      this.report(cause);
      void this.close(!!sent);
      return;
    }

    // 未交给 Pi 的新调用无法从历史还原。此时必须报错，不能通过重建假装交付成功。
    const recover =
      error instanceof AcpSteerRejectedError &&
      !turn.writer.message.content.length &&
      this.sent === this.pending.length
        ? turn.steered
        : undefined;
    const handle = this.prompt;
    void this.close().then(() => {
      if (handle) add_acp_usage(turn.writer.usage, handle.usage);
      if (recover && !turn.signal?.aborted) {
        turn.finish(recover);
      } else {
        turn.writer.fail(cause, !!turn.signal?.aborted);
        turn.finish();
      }
    });
  }

  /** 大结果与已经排队的调用合并交付。追加时到达的新调用留在队尾，不能越过交接。 */
  private async resume_tools(messages: ReplayMessage[]) {
    const prompt = this.prompt!;
    const turn = this.turn!;
    // 从末尾找最近的对应回执。迟到项单独交给 Pi 时，已完成的前项仍在同一段历史中。
    const batch = this.pending.slice(0, this.sent).map(({ call, reply }) => {
      const message = messages.findLast(
        (item): item is ToolResultMessage =>
          item.role === "toolResult" && item.toolCallId === call.id,
      );
      if (!message) throw create_provider_error("Missing ACP tool result");
      return { call, reply, message };
    });
    this.tool_context = messages;

    const steer = batch.some(({ message }) => should_steer_tool_result(message));
    if (steer) {
      if (this.pending.length > this.sent) {
        this.emit_tools();
        return;
      }
      const { blocks } = build_steer_blocks(batch);
      turn.steered = new Set(batch.map(({ call }) => call.id));
      await prompt.steer(blocks);
      if (this.controller.signal.aborted) return;
    }

    for (const { reply, message } of batch) reply.resolve(mcp_result(message, steer));
    this.pending.splice(0, this.sent);
    this.sent = 0;
    if (this.pending.length) this.emit_tools();
    else prompt.set_tool_wait(false);
  }

  /** 接入一次 Pi 流。只有原生追加被明确拒绝且尚未输出时，返回待恢复的调用身份。 */
  async run(
    writer: Writer,
    messages: ReplayMessage[],
    model: string,
    level: string,
    system: string,
    recover: ReadonlySet<string> | undefined,
    signal?: AbortSignal,
  ): Promise<ReadonlySet<string> | undefined> {
    if (this.turn) throw create_provider_error("ACP session busy");
    // ACP 没有 DEFAULT 配置值，显式档位切回默认时需要重建会话。
    const reset =
      !this.matches(system, messages) ||
      (this.level !== undefined && this.level !== level && level === "DEFAULT");
    const settled = Promise.withResolvers<ReadonlySet<string> | undefined>();
    const abort = () => this.fail(signal?.reason);
    this.turn = {
      writer,
      signal,
      detach: () => signal?.removeEventListener("abort", abort),
      finish: settled.resolve,
    };
    signal?.addEventListener("abort", abort, { once: true });
    const offset = reset ? 0 : this.consumed;
    this.consumed = messages.length;

    try {
      if (this.pending.length) {
        if (reset) throw create_provider_error("ACP tool continuation changed");
        await this.resume_tools(messages);
      } else {
        this.system = system;
        if (reset || !this.session) {
          this.setup = this.initialize();
          await this.setup;
        }
        await this.lease!.client.select(this.session, model, level, this.controller.signal);
        this.controller.signal.throwIfAborted();
        this.level = level;
        this.start_prompt(build_prompt_blocks(messages, offset, recover));
      }
    } catch (error) {
      this.fail(error);
    }
    return settled.promise;
  }

  /** 关闭先解除 MCP 等待，再等取消回执和进程退出。后台失败的绑定留到 Pi 回填时摘除。 */
  close(keep_failure = false): Promise<void> {
    this.closing ??= this.release();
    return keep_failure ? this.closing : this.closing.finally(this.remove);
  }

  /** 启动中止、正常完成和进程异常共用资源释放顺序。 */
  private async release() {
    const turn = this.take_turn();
    this.controller.abort();
    for (const entry of this.pending) entry.reply.resolve(CANCELLED_MCP_RESULT);
    this.pending.length = 0;
    await Promise.allSettled([this.setup, this.prompt?.done]);
    if (turn) {
      if (this.prompt) add_acp_usage(turn.writer.usage, this.prompt.usage);
      turn.writer.fail(this.controller.signal.reason, true);
      turn.finish();
    }
    this.tool_context = undefined;
    this.prompt = undefined;
    if (this.session && !this.bridge)
      await this.lease!.client.close_session(this.session).catch(this.report);
    await this.lease?.release().catch(this.report);
    await this.bridge?.close().catch(this.report);
  }
}

/** 同一 SDK 分支只增量发送消息，工程重开或上下文改写后重建 ACP 会话。 */
export class AcpStreams {
  private readonly bindings = new Map<string | symbol, Binding>(); // 带工具的流按 Pi 会话登记，无工具流各自登记。
  private disposed = false; // 服务关闭标记，阻止释放后新建流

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
    read_boundary: (session_id?: string) => symbol,
  ): ProviderStreams["streamSimple"] {
    return (model, context, options) => {
      const writer = new Writer(model);
      void (async () => {
        const system = getCurrentSystemPrompt(context.messages);
        const tools = getCurrentTools(context.messages);
        const session_id = options?.sessionId;
        const warm = !!session_id && options.cacheRetention !== "none" && tools.length > 0;
        // 工程副本保留 Pi 的 `sessionId`，只有本机 `chatId` 能区分副本与原工程。
        const key = tools.length ? JSON.stringify([chat_id, session_id]) : Symbol();
        const messages = context.messages.filter((m) => m.role !== "system");
        const identity = tools.length ? JSON.stringify([warm, tools]) : "";
        const boundary = read_boundary(session_id);
        let recover: ReadonlySet<string> | undefined;

        for (;;) {
          options?.signal?.throwIfAborted();
          if (this.disposed) throw create_provider_error("ACP service closed");

          let binding = this.bindings.get(key);
          if (binding?.failure) {
            const { id, error, usage } = binding.failure;
            binding.failure = undefined;
            await binding.close();
            const last = messages.findLast((m) => m.role === "assistant");
            if (
              binding.identity === identity &&
              binding.boundary === boundary &&
              last?.content.some((part) => part.type === "toolCall" && part.id === id)
            ) {
              add_acp_usage(writer.usage, usage);
              throw error;
            }
            continue;
          }

          if (
            binding &&
            (binding.closing ||
              binding.identity !== identity ||
              binding.boundary !== boundary ||
              (!binding.idle && !binding.matches(system, messages)))
          ) {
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
              session_id,
              this.open,
              this.version(),
              () => {
                if (this.bindings.get(key) === binding) this.bindings.delete(key);
              },
              this.report,
            );
            // 同步登记后再启动生成。同键请求等待旧绑定自行摘除后才会建立新绑定。
            this.bindings.set(key, binding);
          }

          const retry = await binding.run(
            writer,
            messages,
            model.id,
            level,
            system,
            recover,
            options?.signal,
          );
          if (!retry) return;
          recover = retry;
        }
      })().catch((error: unknown) => writer.fail(error, !!options?.signal?.aborted));
      return writer.stream;
    };
  }

  /** 分叉和子代理结算只释放对应的 Pi 会话，保留同一对话的其他绑定。 */
  async close_provider_session(chat_id: string, session_id: string) {
    await this.close_bindings(
      [...this.bindings.values()].filter(
        (binding) => binding.chat_id === chat_id && binding.session_id === session_id,
      ),
    );
  }

  /** 释放指定对话的暖会话与临时流；`only_unfinished` 仅清理未完结或失败绑定，保留正常空闲暖会话。 */
  async close_session(chat_id: string, only_unfinished = false) {
    await this.close_bindings(
      [...this.bindings.values()].filter(
        (binding) => binding.chat_id === chat_id && (!only_unfinished || !binding.idle),
      ),
    );
  }

  /** 关闭服务时排空全部暖会话和在途绑定。 */
  async dispose() {
    this.disposed = true;
    await this.close_bindings([...this.bindings.values()]);
  }

  /** 并行关闭指定会话，并在全部资源释放后汇总失败。 */
  private async close_bindings(bindings: Binding[]) {
    for (const result of await Promise.allSettled(bindings.map((binding) => binding.close()))) {
      if (result.status === "rejected") this.report(result.reason);
    }
  }
}
