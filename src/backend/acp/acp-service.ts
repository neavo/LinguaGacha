import { addAbortListener } from "node:events";
import { randomUUID } from "node:crypto";
import {
  type AntigravityAuthSnapshot,
  ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC,
} from "../../shared/model-auth";
import { LocalProxyServer } from "../../native/local-proxy";
import type { ProxyResolver } from "../../native/proxy-route";
import { read_json_record as record, read_json_string } from "../../domain/json";
import { AppError, to_log_error } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import type { LLMMessage, LLMRequestResult } from "../llm/llm-types";
import type { ModelRequestSnapshot } from "../llm/llm-request";
import { prepare_acp_dir, start_acp_process, type AcpMcpServerConfig } from "./acp-process";
import {
  AcpClient,
  type AcpModelCapability,
  model_options,
  normalize_acp_usage,
  to_acp_prompt_blocks,
} from "./acp-client";
import { AcpStreams } from "./acp-stream";

const SHARED_IDLE_MS = 600_000;
type SharedProcess = {
  client: Promise<AcpClient>;
  active: number;
  timer?: NodeJS.Timeout;
};

/** 普通会话按需复用共享进程，独占会话自行释放进程。 */
export class AcpService {
  private setup: Promise<LocalProxyServer> | undefined;
  private readonly stop = new AbortController();
  private shared: SharedProcess | undefined;
  private probed = false; // 明确的鉴权结果可以复用，探活异常允许重试。
  private checking: Promise<AntigravityAuthSnapshot> | undefined;
  private state: AntigravityAuthSnapshot = {
    instance_id: randomUUID(),
    revision: 0,
    status: "checking",
  };
  private readonly active = new Set<Promise<unknown>>();
  private readonly capabilities = new Map<string, AcpModelCapability>();
  /** 模型设置和请求准备共享 CLI 回报的档位与上下文容量。 */
  get_cached_model_capability(id: string) {
    return this.capabilities.get(id);
  }
  readonly streams: AcpStreams;

  /** 模型目录和无工具请求共用连接，带工具的流通过独立租约取得专属配置。 */
  constructor(
    private readonly root: () => string,
    private readonly version: () => string,
    private readonly resolver: ProxyResolver,
    private readonly report: (error: unknown) => void = () => {},
    private readonly publish?: (
      topic: string,
      payload: { snapshot: AntigravityAuthSnapshot },
    ) => void,
  ) {
    this.streams = new AcpStreams((mcp, signal) => this.acquire(mcp, signal), version, this.report);
  }
  /** 各进程共用同一代理，握手失败时由启动方关闭子进程并回收目录。 */
  private async open(mcp: AcpMcpServerConfig | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    this.setup ??= prepare_acp_dir(this.root())
      .then(() => LocalProxyServer.start(this.resolver))
      .catch((error: unknown) => {
        this.setup = undefined;
        throw error;
      });
    const proxy = await this.setup;
    signal.throwIfAborted();
    const process = await start_acp_process(this.root(), proxy.url, this.report, mcp).catch(
      (error: unknown) => {
        if (
          error instanceof AppError &&
          error.diagnostic_context["reason"] === "acp_binary_not_found"
        )
          this.update("disconnected", true);
        throw error;
      },
    );
    const client = new AcpClient(
      process,
      (id, update) => this.capabilities.set(id, { ...this.capabilities.get(id), ...update }),
      (status) => this.update(status, true),
      this.report,
    );
    try {
      await client.initialize(this.version(), signal);
      return client;
    } catch (error) {
      await process.close().catch(this.report); // 清理错误单独记录，保留首次握手失败的原因。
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
  private update(status: AntigravityAuthSnapshot["status"], confirmed = false) {
    if (this.stop.signal.aborted) return;
    if (confirmed) this.probed = true;
    if (status === this.state.status) return;
    this.state = { ...this.state, revision: this.state.revision + 1, status };
    this.publish?.(ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC, { snapshot: this.state });
  }

  /** 带工具对话独占进程与隔离目录并随对话退出；无工具会话借用共享进程，单个请求取消只结束自己的等待。 */
  private async acquire(mcp: AcpMcpServerConfig | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    if (mcp !== undefined) {
      const client = await this.open(mcp, signal);
      return { client, release: () => client.process.close() };
    }
    const shared: SharedProcess = this.shared ?? {
      client: this.open(undefined, this.stop.signal),
      active: 0,
    };
    if (!this.shared) {
      this.shared = shared;
      const forget = () => {
        clearTimeout(shared.timer);
        if (this.shared === shared) this.shared = undefined;
      };
      void shared.client.then((client) => client.process.exited).then(forget, forget);
    }
    clearTimeout(shared.timer);
    shared.active++;
    const release = (client?: AcpClient) => {
      shared.active--;
      if (shared.active || this.shared !== shared || this.stop.signal.aborted) return;
      // 新借用或进程退出会清除空闲定时器。先摘下当前进程，再异步关闭。
      const retire = () => {
        this.shared = undefined;
        return this.track(
          shared.client.then(
            (client) => client.process.close(),
            () => undefined,
          ),
        );
      };
      if (client?.process.should_rotate) void retire().catch(this.report);
      else
        shared.timer = setTimeout(() => {
          void retire().catch(this.report);
        }, SHARED_IDLE_MS).unref();
    };
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    try {
      const client = await Promise.race([shared.client, cancelled.promise]);
      return { client, release: async () => release(client) };
    } catch (error) {
      release();
      throw error;
    } finally {
      listener[Symbol.dispose]();
    }
  }

  /** 共享进程中的临时会话始终在回调结束后关闭并归还租约。 */
  private async with_session<T>(
    system: string,
    signal: AbortSignal,
    run: (
      client: AcpClient,
      session: Awaited<ReturnType<AcpClient["new_session"]>>,
    ) => T | Promise<T>,
  ) {
    const { client, release } = await this.acquire(undefined, signal);
    try {
      const session = await client.new_session(signal, system);
      try {
        return await run(client, session);
      } finally {
        await client.close_session(session.sessionId).catch(this.report);
      }
    } finally {
      await release();
    }
  }

  /** 启动与事件流重连共用一次探活，真实请求也可以先确认连接。 */
  check_status() {
    if (this.stop.signal.aborted) return Promise.resolve(this.state);
    if (this.checking) return this.checking;
    if (this.probed) return Promise.resolve(this.state);
    this.update("checking");
    this.checking = this.track(
      (async () => {
        const { client, release } = await this.acquire(undefined, this.stop.signal);
        try {
          await client.check_auth(this.stop.signal);
        } finally {
          await release();
        }
      })(),
    )
      .catch((error: unknown) => {
        if (
          error instanceof AppError &&
          (error.code === "model.auth_required" ||
            error.diagnostic_context["reason"] === "acp_binary_not_found")
        )
          return;
        // 并发业务请求可能已确认连接，探活异常只裁决尚未确认的状态。
        if (!this.probed) this.update("disconnected");
        throw error;
      })
      .then(() => this.state)
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  /** 拉取可用模型并在同一临时会话内探测各自真实的思考档位。 */
  list_models() {
    return this.track(
      this.with_session("", this.stop.signal, async (client, session) => {
        const models = model_options(session);
        await client.probe_models(session.sessionId, models, this.stop.signal);
        return models;
      }),
    );
  }
  /** 发起单次非流式 ACP 请求，并随服务停止信号统一取消。 */
  complete_one_shot(snapshot: ModelRequestSnapshot, messages: LLMMessage[], signal: AbortSignal) {
    return this.track(
      this.complete(snapshot, messages, AbortSignal.any([signal, this.stop.signal])),
    );
  }
  /** 将 OneShot 输入映射为单个 ACP 会话，并汇总文本、思考与用量。 */
  private async complete(
    snapshot: ModelRequestSnapshot,
    messages: LLMMessage[],
    signal: AbortSignal,
  ): Promise<LLMRequestResult> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const prompt = messages.flatMap((message) =>
      message.role === "user" ? to_acp_prompt_blocks(message.content) : [],
    );
    return this.with_session(system, signal, async (client, { sessionId: id }) => {
      await client.select(id, snapshot.model_id, snapshot.thinking_level, signal);
      let response_result = "",
        response_think = "";
      const { result } = await client.prompt(id, prompt, signal, (chunk) => {
        if (chunk.type === "text") response_result += chunk.text;
        if (chunk.type === "thinking") response_think += chunk.text;
      });
      const raw_usage = record(result["usage"]);
      const usage = normalize_acp_usage(raw_usage);
      const reason = read_json_string(result["stopReason"]);
      if (!["refusal", "max_tokens", "cancelled", "end_turn", "stop"].includes(reason))
        throw create_provider_error("Antigravity stopped: " + (reason || "unknown"), undefined, {
          retryable: false,
        });
      return {
        response_result: reason === "end_turn" || reason === "stop" ? response_result : "",
        ...(reason === "max_tokens" || reason === "refusal"
          ? {
              response_error: to_log_error(create_provider_error("Antigravity stopped: " + reason)),
            }
          : {}),
        response_think,
        input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
        output_tokens: usage.output - usage.reasoning,
        reasoning_tokens: usage.reasoning,
        usage_complete: typeof raw_usage["totalTokens"] === "number",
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
        while (this.active.size) await Promise.allSettled(this.active);
        const shared = this.shared;
        this.shared = undefined;
        clearTimeout(shared?.timer);
        await shared?.client.then(
          (client) => client.process.close(),
          () => undefined,
        ); // 启动失败时没有待关闭的进程。
      } finally {
        const setup = this.setup;
        this.setup = undefined;
        await setup?.then(
          (proxy) => proxy.close(),
          () => undefined,
        );
      }
    }
  }
}
