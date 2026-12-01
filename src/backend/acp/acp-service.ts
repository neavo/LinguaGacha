import { once, EventEmitter } from "node:events";
import { LocalProxyServer } from "../../native/local-proxy";
import type { ProxyResolver } from "../../native/proxy-route";
import { ACP_MAX_CONCURRENCY } from "../../domain/model";
import { read_json_record as record } from "../../domain/json";
import { AppError, to_log_error } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import type { LLMMessage, LLMRequestResult } from "../llm/llm-types";
import type { ModelRequestSnapshot } from "../llm/llm-request";
import { cleanup_stale_acp_dirs, start_acp_process } from "./acp-process";
import {
  AcpClient,
  type AcpModelCapability,
  model_options,
  read_acp_usage,
  neutralize_slash_commands,
} from "./acp-client";
import { AcpStreams } from "./acp-stream";

const SLOT_IDLE_MS = 60_000;
type Slot = { busy: boolean; system: string; client?: AcpClient; timer?: NodeJS.Timeout };
/** ACP 进程、代理与池的生命周期均由创建它们的 Backend 实例拥有。 */
export class AcpService {
  private setup: Promise<LocalProxyServer> | undefined;
  private readonly stop = new AbortController();
  private readonly slots = new Set<Slot>();
  private readonly released = new EventEmitter();
  private readonly active = new Set<Promise<unknown>>();
  private readonly capabilities = new Map<string, AcpModelCapability>();
  get_cached_model_capability(id: string) {
    return this.capabilities.get(id);
  }
  readonly streams: AcpStreams;
  constructor(
    private readonly root: () => string,
    private readonly version: () => string,
    private readonly resolver?: ProxyResolver,
    private readonly report: (error: unknown) => void = () => {},
  ) {
    this.released.setMaxListeners(0);
    this.streams = new AcpStreams(
      (system, signal) => this.open(system, signal),
      version,
      this.report,
    );
  }
  /** 首次请求共享代理启动和遗留目录回收；握手失败由创建者关闭进程。 */
  private async open(system: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.resolver)
      throw new AppError("runtime.internal_invariant", { message: "ACP proxy resolver missing" });
    const resolver = this.resolver;
    this.setup ??= cleanup_stale_acp_dirs(this.root())
      .then(() => LocalProxyServer.start(resolver))
      .catch((error: unknown) => {
        this.setup = undefined;
        throw error;
      });
    const proxy = await this.setup;
    signal.throwIfAborted();
    const process = await start_acp_process(this.root(), system, proxy.url, this.report);
    const client = new AcpClient(process, (id, update) =>
      this.capabilities.set(id, { ...this.capabilities.get(id), ...update }),
    );
    try {
      await client.initialize(this.version(), signal);
      return client;
    } catch (error) {
      await process.close();
      throw error;
    }
  }
  /** 记录仍持有资源的操作，供 Backend 关闭时排空。 */
  private async track<T>(work: Promise<T>): Promise<T> {
    this.active.add(work);
    try {
      return await work;
    } finally {
      this.active.delete(work);
    }
  }
  /** 独立探测账户模型目录，避免影响已绑定的对话和翻译进程。 */
  list_models() {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(60_000)]);
    return this.track(
      (async () => {
        const client = await this.open("", signal);
        try {
          return model_options(await client.new_session([], signal));
        } finally {
          await client.process.close();
        }
      })(),
    );
  }
  complete_one_shot(snapshot: ModelRequestSnapshot, messages: LLMMessage[], signal: AbortSignal) {
    return this.track(
      this.run_slot(snapshot, messages, AbortSignal.any([signal, this.stop.signal])),
    );
  }
  /** 关闭完成后再归还名额，等待者才可启动替代进程。 */
  private async drop(slot: Slot) {
    clearTimeout(slot.timer);
    slot.busy = true;
    try {
      await slot.client?.process.close();
    } finally {
      this.slots.delete(slot);
      this.released.emit("available");
    }
  }
  /** 选中后立即占用，再进行任何异步启动或重建。 */
  private async acquire_slot(system: string, signal: AbortSignal): Promise<Slot> {
    let slot: Slot | undefined;
    while (!slot) {
      signal.throwIfAborted();
      slot =
        [...this.slots].find((s) => !s.busy && s.system === system) ??
        [...this.slots].find((s) => !s.busy);
      if (!slot && this.slots.size < ACP_MAX_CONCURRENCY) {
        slot = { busy: false, system };
        this.slots.add(slot);
      }
      if (!slot) await once(this.released, "available", { signal });
    }
    slot.busy = true;
    clearTimeout(slot.timer);
    return slot;
  }
  /** 系统指令写在进程目录中；仅相同指令的请求可以复用该进程。 */
  private async run_slot(
    snapshot: ModelRequestSnapshot,
    messages: LLMMessage[],
    signal: AbortSignal,
  ): Promise<LLMRequestResult> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const prompt: object[] = [];
    for (const message of messages)
      if (message.role === "user") {
        const content =
          typeof message.content === "string"
            ? [{ type: "text" as const, text: message.content }]
            : message.content;
        for (const part of content) {
          if (part.type === "text")
            prompt.push({ type: "text", text: neutralize_slash_commands(part.text) });
          else if (part.type === "image")
            prompt.push({ type: "image", mimeType: part.mime_type, data: part.data });
          else
            throw create_provider_error(
              "Antigravity supports text and image input only",
              undefined,
              { retryable: false },
            );
        }
      }
    const slot = await this.acquire_slot(system, signal);
    let reusable = false;
    try {
      if (slot.system !== system) {
        await slot.client?.process.close();
        delete slot.client;
        slot.system = system;
      }
      const client = (slot.client ??= await this.open(system, signal));
      const { sessionId: id } = await client.new_session([], signal);
      await client.select(id, snapshot.model_id, snapshot.thinking_level, signal);
      let response_result = "",
        response_think = "";
      client.on_update = (update) => {
        const text = record(update["content"])["text"];
        if (typeof text !== "string") return;
        if (update["sessionUpdate"] === "agent_message_chunk") response_result += text;
        if (update["sessionUpdate"] === "agent_thought_chunk") response_think += text;
      };
      const result = await client.prompt(id, prompt, signal);
      const usage = read_acp_usage(result["usage"]);
      const reason = result["stopReason"];
      if (!["refusal", "max_tokens", "cancelled", "end_turn"].includes(String(reason)))
        throw create_provider_error("Antigravity stopped: " + String(reason), undefined, {
          retryable: false,
        });
      try {
        await client.close_session(id);
        reusable = true;
      } catch (error) {
        // 已取得生成结果；关闭失败时丢弃进程，避免重试同一次生成。
        this.report(error);
      }
      client.on_update = () => {};
      signal.throwIfAborted();
      return {
        response_result: reason === "end_turn" ? response_result : "",
        ...(reason === "max_tokens" || reason === "refusal"
          ? {
              response_error: to_log_error(create_provider_error("Antigravity stopped: " + reason)),
            }
          : {}),
        response_think,
        input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
        output_tokens: Math.max(0, usage.output - usage.reasoning),
        reasoning_tokens: usage.reasoning,
        usage_complete: typeof record(result["usage"])["totalTokens"] === "number",
        cancelled: reason === "cancelled",
        timeout: false,
      };
    } finally {
      if (!reusable || this.stop.signal.aborted) await this.drop(slot);
      else {
        slot.busy = false;
        const idle = slot;
        slot.timer = setTimeout(() => {
          void this.track(this.drop(idle)).catch(this.report);
        }, SLOT_IDLE_MS);
        slot.timer.unref();
        this.released.emit("available");
      }
    }
  }
  /** 先结束请求与会话，最后释放共用的代理连接。 */
  async dispose() {
    this.stop.abort();
    try {
      const [streams] = await Promise.allSettled([
        this.streams.dispose(),
        Promise.allSettled(this.active),
      ]);
      if (streams.status === "rejected") throw streams.reason;
    } finally {
      try {
        await Promise.all([...this.slots].map((slot) => this.drop(slot)));
      } finally {
        await (await this.setup)?.close();
      }
    }
  }
}
