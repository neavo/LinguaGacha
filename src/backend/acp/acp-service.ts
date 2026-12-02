import { addAbortListener } from "node:events";
import { randomUUID } from "node:crypto";
import {
  type AntigravityAuthSnapshot,
  ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC,
} from "../../shared/model-auth";
import { LocalProxyServer } from "../../native/local-proxy";
import type { ProxyResolver } from "../../native/proxy-route";
import { read_json_record as record } from "../../domain/json";
import { AppError, to_log_error } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import type { LLMMessage, LLMRequestResult } from "../llm/llm-types";
import type { ModelRequestSnapshot } from "../llm/llm-request";
import { prepare_acp_dir, start_acp_process } from "./acp-process";
import {
  AcpClient,
  type AcpModelCapability,
  model_options,
  read_acp_usage,
  neutralize_slash_commands,
} from "./acp-client";
import { AcpStreams } from "./acp-stream";

type SharedProcess = { client: Promise<AcpClient>; users: number };
/** 共享进程按需启动。重检切换到新进程，旧进程在最后一个使用者退出后回收。 */
export class AcpService {
  private setup: Promise<LocalProxyServer> | undefined;
  private readonly stop = new AbortController();
  private shared: SharedProcess | undefined;
  private checking: { force: boolean; result: Promise<AntigravityAuthSnapshot> } | undefined;
  private state: AntigravityAuthSnapshot = {
    instance_id: randomUUID(),
    revision: 0,
    status: "unknown",
    version: null,
    tier: null,
  };
  private readonly active = new Set<Promise<unknown>>();
  private readonly capabilities = new Map<string, AcpModelCapability>();
  /** 模型设置和请求准备共享 CLI 回报的档位与上下文容量。 */
  get_cached_model_capability(id: string) {
    return this.capabilities.get(id);
  }
  readonly streams: AcpStreams;
  constructor(
    private readonly root: () => string,
    private readonly version: () => string,
    private readonly resolver?: ProxyResolver,
    private readonly report: (error: unknown) => void = () => {},
    private readonly publish?: (
      topic: string,
      payload: { snapshot: AntigravityAuthSnapshot },
    ) => void,
  ) {
    this.streams = new AcpStreams(
      (isolated, signal) => this.acquire(isolated, signal),
      version,
      this.report,
    );
  }
  /** 首次请求共享代理启动和遗留目录回收；握手失败由创建者关闭进程。 */
  private async open(isolated: boolean, signal: AbortSignal, current: () => boolean) {
    signal.throwIfAborted();
    if (!this.resolver)
      throw new AppError("runtime.internal_invariant", { message: "ACP proxy resolver missing" });
    const resolver = this.resolver;
    this.setup ??= prepare_acp_dir(this.root())
      .then(() => LocalProxyServer.start(resolver))
      .catch((error: unknown) => {
        this.setup = undefined;
        throw error;
      });
    const proxy = await this.setup;
    signal.throwIfAborted();
    const process = await start_acp_process(this.root(), isolated, proxy.url, this.report).catch(
      (error: unknown) => {
        if (
          current() &&
          error instanceof AppError &&
          error.diagnostic_context["reason"] === "acp_binary_not_found"
        )
          this.update("missing", null, null);
        throw error;
      },
    );
    const client = new AcpClient(
      process,
      (id, update) => this.capabilities.set(id, { ...this.capabilities.get(id), ...update }),
      (status, version, tier) => {
        if (current()) this.update(status, version, tier);
      },
      this.report,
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
  /** 同一修订同时交付给 HTTP 和 SSE，供模型页判别迟到的响应。 */
  private update(
    status: AntigravityAuthSnapshot["status"],
    version: string | null,
    tier: string | null,
  ) {
    if (status === this.state.status && version === this.state.version && tier === this.state.tier)
      return;
    this.state = { ...this.state, revision: this.state.revision + 1, status, version, tier };
    this.publish?.(ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, { snapshot: this.state });
  }

  /** 独占进程随对话退出；普通会话借用共享进程，单个请求取消只结束自己的等待。 */
  private async acquire(isolated: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (isolated) {
      const client = await this.open(true, signal, () => true);
      return { client, release: client.process.close };
    }
    if (!this.shared) {
      const entry: SharedProcess = {
        users: 0,
        client: this.open(false, this.stop.signal, () => this.shared === entry),
      };
      this.shared = entry;
      const forget = () => {
        if (this.shared === entry) this.shared = undefined;
      };
      void entry.client.then((client) => client.process.exited).then(forget, forget);
    }
    const entry = this.shared;
    entry.users++;
    const release = async () => {
      if (--entry.users === 0 && this.shared !== entry)
        await entry.client.then(
          (client) => client.process.close(),
          () => undefined,
        );
    };
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    try {
      return { client: await Promise.race([entry.client, cancelled.promise]), release };
    } catch (error) {
      // 启动失败没有可释放的进程。仅取消等待时才可能需要收尾旧进程。
      if (signal.aborted) void this.track(release()).catch(this.report);
      else entry.users--;
      throw error;
    } finally {
      listener[Symbol.dispose]();
    }
  }

  /** 有在途会话时，最后一个 release 负责关闭旧进程。 */
  private async retire_shared() {
    const old = this.shared;
    this.shared = undefined;
    if (old && !old.users) await (await old.client).process.close();
  }

  private async with_session<T>(
    system: string,
    signal: AbortSignal,
    run: (
      client: AcpClient,
      session: Awaited<ReturnType<AcpClient["new_session"]>>,
    ) => T | Promise<T>,
  ) {
    const { client, release } = await this.acquire(false, signal);
    try {
      const session = await client.new_session([], signal, system);
      try {
        return await run(client, session);
      } finally {
        await client.close_session(session.sessionId).catch(this.report);
      }
    } finally {
      await release();
    }
  }

  /** 自动检查复用已有结果；手动重检在上一轮结束后重新读取本机凭据。 */
  check_status(force: boolean) {
    const previous = this.checking;
    if (previous && (!force || previous.force)) return previous.result;
    if (!force && this.state.status !== "unknown") return Promise.resolve(this.state);
    const result = this.track(
      (async () => {
        if (previous) await Promise.allSettled([previous.result]);
        this.stop.signal.throwIfAborted();
        if (force) void this.track(this.retire_shared()).catch(this.report);
        this.update("checking", this.state.version, this.state.tier);
        try {
          await this.with_session("", this.stop.signal, () => undefined);
        } catch (error) {
          const expected =
            error instanceof AppError &&
            (error.code === "model.auth_required" ||
              error.diagnostic_context["reason"] === "acp_binary_not_found");
          if (!expected) {
            this.update("unknown", null, null);
            throw error;
          }
        }
        return this.state;
      })(),
    ).finally(() => {
      if (this.checking?.result === result) this.checking = undefined;
    });
    this.checking = { force, result };
    return result;
  }

  list_models() {
    return this.track(
      this.with_session("", this.stop.signal, (_client, session) => model_options(session)),
    );
  }
  complete_one_shot(snapshot: ModelRequestSnapshot, messages: LLMMessage[], signal: AbortSignal) {
    return this.track(
      this.complete(snapshot, messages, AbortSignal.any([signal, this.stop.signal])),
    );
  }
  private async complete(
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
    return this.with_session(system, signal, async (client, { sessionId: id }) => {
      await client.select(id, snapshot.model_id, snapshot.thinking_level, signal);
      let response_result = "",
        response_think = "";
      const result = await client.prompt(id, prompt, signal, (update) => {
        const text = record(update["content"])["text"];
        if (typeof text !== "string") return;
        if (update["sessionUpdate"] === "agent_message_chunk") response_result += text;
        if (update["sessionUpdate"] === "agent_thought_chunk") response_think += text;
      });
      const usage = read_acp_usage(result["usage"]);
      const reason = result["stopReason"];
      if (!["refusal", "max_tokens", "cancelled", "end_turn"].includes(String(reason)))
        throw create_provider_error("Antigravity stopped: " + String(reason), undefined, {
          retryable: false,
        });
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
    });
  }
  /** 先结束请求与会话，最后释放共用的代理连接。 */
  async dispose() {
    this.stop.abort();
    try {
      await this.streams.dispose();
    } finally {
      try {
        // 在途请求取消时可能登记新的回收任务，排空后才能关闭代理。
        while (this.active.size) await Promise.allSettled(this.active);
        await this.retire_shared();
      } finally {
        await (await this.setup)?.close();
      }
    }
  }
}
