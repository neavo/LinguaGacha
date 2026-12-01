import { read_json_record as record, read_json_integer, type JsonRecord } from "../../domain/json";
import { is_model_thinking_level, type ModelThinkingLevel } from "../../domain/model";
import { AppError } from "../../shared/error";
import { t_main_log } from "../log/log-text";
import { create_provider_error } from "../network/provider-error";
import type { AcpProcess } from "./acp-process";

/** 只累计供应商报告的用量；完整性由请求入口单独判断。 */
export function read_acp_usage(result: unknown) {
  const usage = record(result);
  const tokens = (key: string) => Math.max(0, read_json_integer(usage[key], 0));
  return {
    input: tokens("inputTokens"),
    output: tokens("outputTokens"),
    cacheRead: tokens("cachedReadTokens"),
    cacheWrite: tokens("cachedWriteTokens"),
    reasoning: tokens("thoughtTokens"),
    totalTokens: tokens("totalTokens"),
  };
}

const MAX_STDERR_BYTES = 16_384;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const IDLE_MS = 600_000;

/** 转义 CLI 命令入口，保留待翻译文本。 */
export const neutralize_slash_commands = (text: string) =>
  text.replace(/(^\/|(?<!\S)\/(?:plan|usage|logout)\b)/gu, (match) => "\u200b" + match);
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
  private model_id = "";
  private retries = 0;
  /** 切换模型会替换可用思考档位，缓存必须跟随服务端回执。 */
  private observe_options(result: JsonRecord) {
    const options = records(result["configOptions"]);
    const id = options.find((option) => option["id"] === "model")?.["currentValue"];
    if (typeof id !== "string") return;
    this.model_id = id;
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
  public on_update: (update: JsonRecord) => void = () => {};
  private reset_idle_timer?: (waiting?: boolean) => void;
  /** 等待产品工具期间由对话的工具时限接管，回填时恢复生成计时。 */
  tool_wait(waiting: boolean) {
    this.reset_idle_timer?.(waiting);
  }

  constructor(
    public readonly process: AcpProcess,
    private readonly observe: (id: string, capability: AcpModelCapability) => void,
  ) {
    const { child } = process;
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
          this.fail(create_provider_error("ACP frame too large"));
          return;
        }
        let msg: JsonRecord;
        try {
          msg = record(JSON.parse(line));
        } catch {
          continue;
        } // CLI 启动噪声不是协议帧。
        this.receive(msg);
      }
      if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
        buffer = "";
        this.fail(create_provider_error("ACP frame too large"));
      }
    });
    // 只保留脱敏后的诊断尾部，避免 CLI 错误把桥接凭据带入日志。
    let stderr_tail = "";
    let stderr_line = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr_line += chunk;
      const lines = stderr_line.split(/\r?\n/u);
      stderr_line = (lines.pop() ?? "").slice(-MAX_STDERR_BYTES);
      for (const line of lines) {
        const safe = line
          .replace(/(Bearer\s+)[^\s"']+/giu, "$1[redacted]")
          .replace(
            /((?:access_token|refresh_token|api_key|password|client_secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
            "$1[redacted]",
          );
        stderr_tail = Buffer.from(stderr_tail + safe + "\n")
          .subarray(-MAX_STDERR_BYTES)
          .toString();
        if (!/429|RESOURCE_EXHAUSTED/iu.test(line)) continue;
        const retry =
          Number(/(?:retry|backoff|delay).*?(\d+(?:\.\d+)?)\s*s/iu.exec(line)?.[1] ?? 0) * 1000;
        if (++this.retries > 2 || retry > 15000)
          this.fail(
            create_provider_error("Antigravity rate limit", 429, {
              retry_after_ms: retry || undefined,
            }),
          );
      }
    });
    child.stdin.on("error", (error) => this.fail(error));
    void process.exited.then(() =>
      this.fail(
        create_provider_error("Antigravity CLI exited", undefined, { stderr: stderr_tail }),
      ),
    );
  }
  /** 管道故障同时终止在途调用，并阻止已失效连接继续接单。 */
  private fail(error: unknown) {
    this.failure ??= error;
    for (const deferred of this.pending.values()) deferred.reject(error);
    this.pending.clear();
  }
  private send(frame: object) {
    this.process.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  /** 更新、反向权限请求和请求回执共用一条标准输出。 */
  private receive(msg: JsonRecord) {
    const method = msg["method"],
      id = msg["id"],
      params = record(msg["params"]);
    if (typeof method === "string") {
      if (method === "session/update") {
        this.reset_idle_timer?.();
        const update = record(params["update"]);
        const size = update["size"];
        if (
          update["sessionUpdate"] === "usage_update" &&
          typeof size === "number" &&
          size > 0 &&
          this.model_id
        )
          this.observe(this.model_id, { window: size });
        this.on_update(update);
        return;
      }
      if (id === undefined) return;
      if (method === "session/request_permission") {
        const name = record(params["toolCall"])["name"];
        const allow =
          typeof name === "string" && name.startsWith("mcp_lg-bridge_")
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
      reply?.reject(
        error["code"] === -32000 && /auth|login/iu.test(String(error["message"]))
          ? new AppError("model.auth_required", {
              message: t_main_log("model_page.antigravity.login"),
            })
          : create_provider_error(
              error,
              /429|RESOURCE_EXHAUSTED/iu.test(String(error["message"])) ? 429 : undefined,
            ),
      );
    } else reply?.resolve(record(msg["result"]));
  }
  private async call(method: string, params: unknown, signal: AbortSignal) {
    // 初始化、开会话及配置确认也可能挂起，生成阶段使用独立的不活动时限。
    if (method !== "session/prompt")
      signal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = ++this.next,
      reply = Promise.withResolvers<JsonRecord>();
    const abort = () => reply.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    this.pending.set(id, reply);
    try {
      this.send({ id, method, params });
      return await reply.promise;
    } finally {
      signal.removeEventListener("abort", abort);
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
    this.close_supported = !!record(record(result["agentCapabilities"])["sessionCapabilities"])[
      "close"
    ];
  }
  /** 回环工具和工作目录仅属于本次会话，保持默认权限模式。 */
  async new_session(mcpServers: unknown[], signal: AbortSignal) {
    const result = await this.call("session/new", { cwd: this.process.cwd, mcpServers }, signal);
    const id = result["sessionId"];
    if (typeof id !== "string" || !id) throw create_provider_error("Missing ACP session ID");
    this.observe_options(result);
    const mode = record(result["modes"])["currentModeId"];
    if (typeof mode === "string" && mode !== "default")
      await this.call("session/set_mode", { sessionId: id, modeId: "default" }, signal);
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
      this.observe_options(result);
      if (
        !records(result["configOptions"]).some(
          (option) => option["id"] === configId && option["currentValue"] === value,
        )
      )
        throw create_provider_error(
          "Antigravity did not select " + configId + ": " + value,
          undefined,
          { retryable: false },
        );
      return result;
    };
    const options = await set("model", model);
    if (level === "DEFAULT") return;
    const value = level.toLowerCase();
    const thought = records(options["configOptions"]).find(
      (option) => option["id"] === "thought_level",
    );
    if (!records(thought?.["options"]).some((option) => option["value"] === value))
      throw create_provider_error(
        "Antigravity does not offer " + value + " thinking for " + model,
        undefined,
        { retryable: false },
      );
    await set("thought_level", value);
  }
  /** 先通知对端取消；宽限期届满后由调用者回收占用的进程。 */
  async prompt(sessionId: string, prompt: unknown[], signal: AbortSignal) {
    signal.throwIfAborted();
    this.retries = 0;
    const timeout = new AbortController();
    let waiting = false;
    const timer = setTimeout(() => {
      if (waiting) timer.refresh();
      else timeout.abort(create_provider_error("Antigravity prompt timed out"));
    }, IDLE_MS);
    this.reset_idle_timer = (paused?: boolean) => {
      if (paused !== undefined) waiting = paused;
      timer.refresh();
    };
    const combined = AbortSignal.any([signal, timeout.signal]);
    const grace = new AbortController();
    let kill_timer: NodeJS.Timeout | undefined;
    const cancel = () => {
      this.send({ method: "session/cancel", params: { sessionId } });
      kill_timer = setTimeout(() => grace.abort(combined.reason), 1500);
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
      delete this.reset_idle_timer;
    }
  }
  async close_session(sessionId: string) {
    if (!this.close_supported) return;
    await this.call("session/close", { sessionId }, AbortSignal.timeout(1500));
  }
}
