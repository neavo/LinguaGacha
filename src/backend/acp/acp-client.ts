import { read_json_record as record, read_json_integer, type JsonRecord } from "../../domain/json";
import { is_model_thinking_level, type ModelThinkingLevel } from "../../domain/model";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { LLMContent } from "../llm/llm-types";
import { AppError } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import type { AcpProcess } from "./acp-process";

/** 只累计供应商报告的用量；完整性由请求入口单独判断。 */
export function normalize_acp_usage(usage: JsonRecord) {
  const tokens = (key: string) => Math.max(0, read_json_integer(usage[key], 0));
  const output = tokens("outputTokens");
  return {
    input: tokens("inputTokens"),
    output,
    cacheRead: tokens("cachedReadTokens"),
    cacheWrite: tokens("cachedWriteTokens"),
    reasoning: Math.min(output, tokens("thoughtTokens")),
    totalTokens: tokens("totalTokens"),
  };
}

export const ACP_MCP_BRIDGE_NAME = "lg-bridge";
const ACP_AUTH_REQUIRED_CODE = -32000;
const RATE_LIMIT = /(?:^|\D)429(?:$|\D)|RESOURCE_EXHAUSTED/iu;
const RPC_TIMEOUT_MS = 60_000;
const CLOSE_GRACE_MS = 1500;
const MAX_STDERR_CHARS = 16_384;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const IDLE_MS = 600_000;

/** 转义 CLI 命令入口，保留待翻译文本。 */
export const neutralize_slash_commands = (text: string) =>
  text.replace(/(^\/|(?<!\S)\/(?:plan|usage|logout)\b)/gu, (match) => "\u200b" + match);
export function to_acp_prompt_blocks(
  content: string | readonly (LLMContent | TextContent | ImageContent)[],
) {
  if (typeof content === "string")
    return [{ type: "text", text: neutralize_slash_commands(content) }];
  return content.map((part) => {
    if (part.type === "text") return { type: "text", text: neutralize_slash_commands(part.text) };
    if (part.type === "image")
      return {
        type: "image",
        mimeType: "mime_type" in part ? part.mime_type : part.mimeType,
        data: part.data,
      };
    throw create_provider_error("Antigravity supports text and image input only", undefined, {
      retryable: false,
    });
  });
}

export function extract_acp_update_text(update: JsonRecord) {
  const text = record(update["content"])["text"];
  if (typeof text !== "string") return;
  if (update["sessionUpdate"] === "agent_message_chunk") return { type: "text" as const, text };
  if (update["sessionUpdate"] === "agent_thought_chunk") return { type: "thinking" as const, text };
}

function redact_diagnostic(line: string) {
  return line
    .replace(/(Bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(
      /((?:access_token|refresh_token|api_key|password|client_secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
      "$1[redacted]",
    );
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(record) : [];
}

/** 优先返回基础模型；旧版对端只返回展开后的模型列表。 */
export function model_options(session: JsonRecord) {
  const option = records(session["configOptions"]).find((item) => item["id"] === "model");
  const values = records(option?.["options"]).flatMap((item) =>
    item["options"] ? records(item["options"]) : [item],
  );
  return (values.length ? values : records(record(session["models"])["availableModels"])).flatMap(
    (item) => {
      const id = item["value"] ?? item["modelId"];
      return typeof id === "string" ? [{ id, name: String(item["name"] ?? id) }] : [];
    },
  );
}

export type AcpModelCapability = { levels?: ModelThinkingLevel[]; window?: number };
export type AcpCapabilityReader = {
  get_cached_model_capability(id: string): AcpModelCapability | undefined;
};
/** 一个 stdio 连接复用请求编号；供应商反向请求独立回复。 */
export class AcpClient {
  private append_supported = false;
  private readonly options = new Map<string, JsonRecord[]>();
  private readonly prompts = new Map<
    string,
    {
      update: (update: JsonRecord) => void;
      refresh: (waiting?: boolean) => void;
      rate_limit: (delay: number) => void;
    }
  >();
  /** 切换模型会替换可用思考档位，缓存必须跟随服务端回执。 */
  private observe_options(sessionId: string, result: JsonRecord) {
    const options = records(result["configOptions"]);
    this.options.set(sessionId, options);
    const id = options.find((option) => option["id"] === "model")?.["currentValue"];
    if (typeof id !== "string") return;
    const thought = options.find((option) => option["id"] === "thought_level");
    const levels = records(thought?.["options"])
      .map((o) => String(o["value"]).toUpperCase())
      .filter(is_model_thinking_level);
    if (levels.length) this.observe(id, { levels: ["DEFAULT", ...levels] });
  }

  private next = 0;
  private pending = new Map<number, ReturnType<typeof Promise.withResolvers<JsonRecord>>>();
  private failure: unknown;
  private close_supported = false;
  /** 工具执行期间暂停对应会话的生成超时。 */
  tool_wait(sessionId: string, waiting: boolean) {
    this.prompts.get(sessionId)?.refresh(waiting);
  }

  constructor(
    public readonly process: AcpProcess,
    private readonly observe: (id: string, capability: AcpModelCapability) => void,
    private readonly observe_auth: (status: "connected" | "disconnected") => void = () => {},
    private readonly report: (error: unknown) => void = () => {},
  ) {
    const { child } = process;
    let parts: Buffer[] = [];
    let bytes = 0;
    // 在原始字节上分帧，跨块的 UTF-8 字符只在整帧到齐后解码一次。
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.failure) return;
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(0x0a, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        bytes += part.length;
        if (bytes > MAX_FRAME_BYTES) {
          parts = [];
          this.fail(create_provider_error("ACP frame too large"));
          return;
        }
        if (end < 0) {
          parts.push(part);
          return;
        }
        const line = parts.length ? Buffer.concat([...parts, part], bytes) : part;
        parts = [];
        bytes = 0;
        start = end + 1;
        let msg: JsonRecord;
        try {
          msg = record(JSON.parse(line.toString("utf8")));
        } catch {
          continue;
        } // CLI 启动噪声不是协议帧。
        this.receive(msg);
      }
    });
    // 只保留脱敏后的诊断尾部，避免 CLI 错误把桥接凭据带入日志。
    let stderr_tail = "";
    let stderr_line = "";
    let discarded_line = false;
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr_line += chunk;
      const lines = stderr_line.split(/\r?\n/u);
      stderr_line = lines.pop() ?? "";
      for (const line of lines) {
        if (discarded_line) {
          discarded_line = false;
          continue;
        }
        stderr_tail = (stderr_tail + redact_diagnostic(line) + "\n").slice(-MAX_STDERR_CHARS);
        if (!RATE_LIMIT.test(line)) continue;
        const retry =
          Number(/(?:retry|backoff|delay).*?(\d+(?:\.\d+)?)\s*s/iu.exec(line)?.[1] ?? 0) * 1000;
        // stderr 没有 sessionId；并行生成时只采用各自的协议错误。
        if (this.prompts.size === 1) this.prompts.values().next().value?.rate_limit(retry);
      }
      // 丢弃超长未终止行，截断凭据前缀会使后续脱敏失效。
      if (stderr_line.length > MAX_STDERR_CHARS) discarded_line = true;
      if (discarded_line) stderr_line = "";
    });
    child.stdin.on("error", (error) => this.fail(error));
    void process.exited.then(() =>
      this.fail(
        create_provider_error("Antigravity CLI exited", undefined, {
          stderr: (stderr_tail + redact_diagnostic(stderr_line)).slice(-MAX_STDERR_CHARS),
        }),
      ),
    );
  }
  /** 管道故障同时终止在途调用，并阻止已失效连接继续接单。 */
  private fail(error: unknown) {
    if (this.failure) return;
    this.failure = error;
    for (const deferred of this.pending.values()) deferred.reject(error);
    this.pending.clear();
    // 协议失效的常驻进程必须退出，下一次请求才能重新握手。
    void this.process.close().catch(this.report);
  }
  private send(frame: object) {
    if (this.failure) throw this.failure;
    if (this.process.child.stdin.destroyed || this.process.child.stdin.writableEnded)
      throw create_provider_error("ACP connection closed");
    this.process.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  /** 更新、反向权限请求和请求回执共用一条标准输出。 */
  private receive(msg: JsonRecord) {
    if (
      this.failure ||
      this.process.child.stdin.destroyed ||
      this.process.child.stdin.writableEnded
    )
      return;
    const method = msg["method"],
      id = msg["id"],
      params = record(msg["params"]);
    if (typeof method === "string") {
      if (method === "session/update") {
        const sessionId = params["sessionId"];
        if (typeof sessionId !== "string") return;
        const prompt = this.prompts.get(sessionId);
        if (!prompt) return;
        prompt.refresh();
        const update = record(params["update"]);
        const size = update["size"];
        if (update["sessionUpdate"] === "usage_update" && typeof size === "number" && size > 0) {
          const model = this.options.get(sessionId)?.find((option) => option["id"] === "model")?.[
            "currentValue"
          ];
          if (typeof model === "string") this.observe(model, { window: size });
        }
        prompt.update(update);
        return;
      }
      if (id === undefined) return;
      if (method === "session/request_permission") {
        const name = record(params["toolCall"])["name"];
        const allow =
          typeof name === "string" && name.startsWith("mcp_" + ACP_MCP_BRIDGE_NAME + "_")
            ? records(params["options"]).find(
                (o) => o["kind"] === "allow_once" || o["optionId"] === "allow",
              )
            : undefined;
        this.send({
          id,
          result: {
            outcome: allow
              ? { outcome: "selected", optionId: allow["optionId"] }
              : { outcome: "cancelled" },
          },
        });
      } else if (method === "elicitation/create") this.send({ id, result: { action: "cancel" } });
      else this.send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (typeof id !== "number") return;
    const reply = this.pending.get(id);
    if (msg["error"]) {
      const error = record(msg["error"]);
      if (error["code"] === ACP_AUTH_REQUIRED_CODE) this.observe_auth("disconnected");
      reply?.reject(
        error["code"] === ACP_AUTH_REQUIRED_CODE
          ? new AppError("model.auth_required", {
              message:
                'Antigravity CLI is not signed in. Run "agy" or "agy acp --login" to sign in.',
            })
          : create_provider_error(
              error,
              RATE_LIMIT.test(String(error["message"])) ? 429 : undefined,
            ),
      );
    } else reply?.resolve(record(msg["result"]));
  }
  private async call(method: string, params: unknown, signal?: AbortSignal) {
    // 初始化、开会话及配置确认也可能挂起，生成阶段使用独立的不活动时限。
    signal?.throwIfAborted();
    const id = ++this.next,
      reply = Promise.withResolvers<JsonRecord>();
    const timer =
      method === "session/prompt"
        ? undefined
        : setTimeout(
            () => reply.reject(create_provider_error("ACP request timed out: " + method)),
            method === "session/close" ? CLOSE_GRACE_MS : RPC_TIMEOUT_MS,
          );
    const abort = () => reply.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    this.pending.set(id, reply);
    try {
      this.send({ id, method, params });
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.pending.delete(id);
    }
  }
  /** 握手声明宿主能力，仅在对端支持时主动释放单个会话。 */
  async initialize(version: string, signal: AbortSignal) {
    const result = await this.call(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "linguagacha", version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      signal,
    );
    if (result["protocolVersion"] !== 1)
      throw create_provider_error("Unsupported ACP protocol version");
    const meta = record(record(result["agentCapabilities"])["_meta"]);
    this.append_supported = record(record(meta["antigravity"])["systemPrompt"])["append"] === true;
    this.close_supported = !!record(record(result["agentCapabilities"])["sessionCapabilities"])[
      "close"
    ];
  }
  /** 每个会话单独声明回环工具，保持默认权限模式。 */
  async new_session(mcpServers: unknown[], signal: AbortSignal, system = "") {
    if (system && !this.append_supported)
      throw create_provider_error(
        "Update Antigravity CLI to support session system prompts",
        undefined,
        { retryable: false },
      );
    const result = await this.call(
      "session/new",
      {
        cwd: this.process.cwd,
        mcpServers,
        ...(system && { _meta: { antigravity: { systemPrompt: { append: system } } } }),
      },
      signal,
    );
    const id = result["sessionId"];
    if (typeof id !== "string" || !id) throw create_provider_error("Missing ACP session ID");
    this.process.track_session(id); // 后续模式设置可能失败，已创建的会话仍归本进程回收。
    this.observe_auth("connected");
    const mode = record(result["modes"])["currentModeId"];
    if (typeof mode === "string" && mode !== "default") {
      try {
        await this.call("session/set_mode", { sessionId: id, modeId: "default" }, signal);
      } catch (error) {
        await this.close_session(id).catch(this.report);
        throw error;
      }
    }
    this.observe_options(id, result);
    return { ...result, sessionId: id };
  }
  /** 先确认模型切换，再用该模型实际提供的档位设置思考等级。 */
  async select(sessionId: string, model: string, level: string, signal: AbortSignal) {
    const set = async (configId: string, value: string) => {
      const result = await this.call(
        "session/set_config_option",
        { sessionId, configId, value },
        signal,
      );
      this.observe_options(sessionId, result);
      if (
        !this.options
          .get(sessionId)
          ?.some((option) => option["id"] === configId && option["currentValue"] === value)
      )
        throw create_provider_error(
          "Antigravity did not select " + configId + ": " + value,
          undefined,
          { retryable: false },
        );
    };
    const current = this.options.get(sessionId) ?? [];
    if (current.find((option) => option["id"] === "model")?.["currentValue"] !== model)
      await set("model", model);
    if (level === "DEFAULT") return;
    const value = level.toLowerCase();
    const thought = this.options.get(sessionId)?.find((option) => option["id"] === "thought_level");
    if (!records(thought?.["options"]).some((option) => option["value"] === value))
      throw create_provider_error(
        "Antigravity does not offer " + value + " thinking for " + model,
        undefined,
        { retryable: false },
      );
    if (thought?.["currentValue"] !== value) await set("thought_level", value);
  }
  /** 取消只作用于当前会话；宽限期届满后由调用方关闭会话。 */
  async prompt(
    sessionId: string,
    prompt: unknown[],
    signal: AbortSignal,
    update: (update: JsonRecord) => void,
  ) {
    signal.throwIfAborted();
    let retries = 0;
    const timeout = new AbortController();
    let waiting = false;
    const timer = setTimeout(() => {
      if (waiting) timer.refresh();
      else timeout.abort(create_provider_error("Antigravity prompt timed out"));
    }, IDLE_MS);
    this.prompts.set(sessionId, {
      update,
      refresh: (paused?: boolean) => {
        if (paused !== undefined) waiting = paused;
        timer.refresh();
      },
      rate_limit: (delay) => {
        if (++retries > 2 || delay > 15000)
          timeout.abort(
            create_provider_error("Antigravity rate limit", 429, {
              retry_after_ms: delay || undefined,
            }),
          );
      },
    });
    const combined = AbortSignal.any([signal, timeout.signal]);
    const grace = new AbortController();
    let kill_timer: NodeJS.Timeout | undefined;
    const cancel = () => {
      try {
        this.send({ method: "session/cancel", params: { sessionId } });
      } catch (error) {
        grace.abort(error);
        return;
      }
      kill_timer = setTimeout(() => grace.abort(combined.reason), CLOSE_GRACE_MS);
    };
    combined.addEventListener("abort", cancel, { once: true });
    try {
      const result = await this.call("session/prompt", { sessionId, prompt }, grace.signal);
      combined.throwIfAborted();
      return result;
    } finally {
      clearTimeout(kill_timer);
      clearTimeout(timer);
      combined.removeEventListener("abort", cancel);
      this.prompts.delete(sessionId);
    }
  }
  async close_session(sessionId: string) {
    this.options.delete(sessionId);
    if (!this.close_supported) return;
    await this.call("session/close", { sessionId });
  }
}
