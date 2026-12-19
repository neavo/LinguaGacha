import {
  read_json_record as record,
  read_json_integer,
  read_json_string,
  type JsonRecord,
} from "../../domain/json";
import { is_model_thinking_level, type ModelThinkingLevel } from "../../domain/model";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { LLMContent } from "../llm/llm-types";
import { AppError } from "../../shared/error";
import { create_provider_error } from "../network/provider-error";
import { ACP_MCP_BRIDGE_NAME, type AcpProcess } from "./acp-process";

/** 供应商报告的分项用量合计；窗口占用单独由 `usage_update.used` 或最后回执决定。 */
export type AcpUsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
};

/** 创建归零的用量分项累计对象。 */
export function empty_acp_usage(): AcpUsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

/** 将一份用量增量合并到目标累计对象。 */
export function add_acp_usage(target: AcpUsageTotals, delta: Readonly<AcpUsageTotals>): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  target.reasoning += delta.reasoning;
}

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

/** 只有明确的追加参数拒绝才能尝试从已提交的工具结果恢复。 */
export class AcpSteerRejectedError extends Error {
  /** 保留原协议错误，恢复不适用时仍按供应商错误分类。 */
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason), { cause: reason });
  }
}

const INVALID_PARAMS = -32602; // JSON-RPC Invalid params
const BAD_REQUEST = 400; // `agy` 也可能通过通知报告无效的追加内容。
const ACP_AUTH_REQUIRED_CODE = -32000; // agy 未登录时的 JSON-RPC 错误码
const ACP_NON_RETRYABLE_CODES = new Set([-32700, -32600, -32601, INVALID_PARAMS]); // 确定性 JSON-RPC 协议或参数错误，重试无意义
const RATE_LIMIT = /(?:^|\D)429(?:$|\D)|RESOURCE_EXHAUSTED/iu; // 识别限流错误文案的匹配模式
const RPC_TIMEOUT_MS = 60_000; // 普通 JSON-RPC 往返及运行中追加交接的超时上限（毫秒）
const CLOSE_GRACE_MS = 1500; // 关闭会话或取消生成后的等待宽限（毫秒）
const MAX_NOTICE_CHARS = 16_384; // 单条协议通知识别长度上限，防误扫长正文
const MAX_STDERR_CHARS = 16_384; // 退出诊断保留的脱敏 stderr 尾部上限
const MAX_FRAME_BYTES = 32 * 1024 * 1024; // 单条 stdout JSON 帧字节上限
const IDLE_MS = 600_000; // 限制在途 prompt 连续无更新的时长。
const PLACEHOLDER_MODEL = /^MODEL_PLACEHOLDER_[A-Za-z0-9_]+$/u; // 过滤 agy 内部占位符模型 ID

/** 发往 ACP session/prompt 的内容块，视频以嵌入式二进制资源承载。 */
export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; mimeType: string; data: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };
export type AcpChunk = { type: "text" | "thinking"; text: string }; // 单次流式增量文本或思考片段
/** 逻辑请求的唯一终态回执：含最终 RPC 载荷与窗口读数，用量分项由请求句柄累计。 */
export type AcpPromptResult = {
  result: JsonRecord;
  last_total_tokens: number;
  context_used?: number;
};

/** 一条 ACP 逻辑请求的控制句柄：覆盖初始请求与运行中追加交接，共用唯一监听与取消入口。 */
export type AcpPromptHandle = {
  readonly done: Promise<AcpPromptResult>;
  steer: (prompt: readonly AcpPromptBlock[]) => Promise<void>;
  set_tool_wait: (waiting: boolean) => void;
  readonly usage: Readonly<AcpUsageTotals>; // 在 done 结算后读取，包含取消宽限期内收到的回执。
};

/** 转义 CLI 命令入口，保留待翻译文本。 */
export const neutralize_slash_commands = (text: string) =>
  text.replace(/(^\/|(?<!\S)\/(?:plan|usage|logout)\b)/gu, (match) => "\u200b" + match);
/** 将用户输入映射为 ACP 内容块；具体格式与大小限制由对端校验。 */
export function to_acp_prompt_blocks(
  content: string | readonly (LLMContent | TextContent | ImageContent)[],
): AcpPromptBlock[] {
  if (typeof content === "string")
    return [{ type: "text", text: neutralize_slash_commands(content) }];
  return content.map((part, index) => {
    if (part.type === "text") return { type: "text", text: neutralize_slash_commands(part.text) };
    if (part.type === "image")
      return {
        type: "image",
        mimeType: "mime_type" in part ? part.mime_type : part.mimeType,
        data: part.data,
      };
    if (part.type === "audio") return { type: "audio", mimeType: part.mime_type, data: part.data };
    return {
      type: "resource",
      resource: {
        uri: `attachment://media-${index}`,
        mimeType: part.mime_type,
        blob: part.data,
      },
    };
  });
}

/** 仅放行本会话桥接的 MCP 工具，兼容旧版平铺工具名与新版 call_mcp_tool 分发。 */
function is_bridge_tool_call(tool_call: JsonRecord): boolean {
  const name = tool_call["name"];
  if (typeof name !== "string") return false;
  if (name.startsWith(`mcp_${ACP_MCP_BRIDGE_NAME}_`)) return true;
  return (
    name === "call_mcp_tool" && record(tool_call["rawInput"])["ServerName"] === ACP_MCP_BRIDGE_NAME
  );
}

/** 从 session/update 载荷中提取正文或思考增量。 */
function extract_acp_update_text(update: JsonRecord): AcpChunk | undefined {
  const text = record(update["content"])["text"];
  if (typeof text !== "string") return;
  if (update["sessionUpdate"] === "agent_message_chunk") return { type: "text" as const, text };
  if (update["sessionUpdate"] === "agent_thought_chunk") return { type: "thinking" as const, text };
}

/** 将 agy 通知中的时、分、秒等待时间转换为请求池使用的毫秒。 */
function parse_retry_after_ms(text: string): number | undefined {
  const match =
    /(?:resets?\s+in|after|\bin|retry[^\r\n\d]*)\s*((?:\d+(?:\.\d+)?\s*[hms])(?:\s*\d+(?:\.\d+)?\s*[hms])*)\b/iu.exec(
      text,
    );
  if (!match) return;
  let ms = 0;
  for (const [, value, unit] of match[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/giu)) {
    const lower = unit!.toLowerCase();
    ms += Number(value) * (lower === "h" ? 3_600_000 : lower === "m" ? 60_000 : 1_000);
  }
  return ms > 0 ? Math.round(ms) : undefined;
}

/** 只识别 agy 以 `⚠ ` 开头的单段协议通知，避免误杀正常译文或引用正文。 */
function classify_acp_notice(text: string): "retry_noise" | AppError | undefined {
  const notice = text.trim();
  if (
    !notice.startsWith("⚠ ") ||
    notice.length > MAX_NOTICE_CHARS ||
    /\r?\n[ \t]*\r?\n/u.test(notice)
  )
    return;
  const body = notice.slice(2);
  if (body === "Model produced invalid output.") return "retry_noise";
  const quota =
    /^(?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model\b|RESOURCE_EXHAUSTED \(code (?:429|8)\)(?::|$|\s))/iu.test(
      body,
    );
  const fatal =
    /^(?:agent executor error:|failed to construct executor:|request failed (?:\(code [45]\d{2}\):|with status [45]\d{2}:|with empty body \(code [45]\d{2}\)$))/iu.test(
      body,
    ) || /^[A-Z][A-Z0-9_]{2,} \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::|$|\s)/u.test(body);
  if (!quota && !fatal) return;
  const code = Number(/(?:Error|code|status)\s*\(?([45]\d{2})\)?/iu.exec(body)?.[1]) || undefined;
  const status = quota || code === 429 || /\bRESOURCE_EXHAUSTED\b/u.test(body) ? 429 : code;
  const permanent =
    (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) ||
    /^failed to construct executor:/iu.test(body) ||
    /\b(?:INVALID_ARGUMENT|PERMISSION_DENIED|UNAUTHENTICATED|NOT_FOUND|FAILED_PRECONDITION|UNIMPLEMENTED)\b/u.test(
      body,
    );
  return create_provider_error(body, status, {
    retryable: status === 429 || !permanent,
    retry_after_ms: status === 429 ? parse_retry_after_ms(body) : undefined,
  });
}

/** 脱敏 stderr 诊断行中的 Bearer 令牌与常见凭据字段。 */
function redact_diagnostic(line: string) {
  return line
    .replace(/(Bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(
      /((?:access_token|refresh_token|api_key|password|client_secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu,
      "$1[redacted]",
    );
}

/** 将未知数组安全收敛为 JSON 对象数组。 */
function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(record) : [];
}

/** 1.4 使用 thinking_level 作为 id；thought_level 类别可稳定识别该配置。 */
function find_thought_option(options: JsonRecord[]) {
  return options.find(
    (option) => option["category"] === "thought_level" || option["id"] === "thought_level",
  );
}

/** 读取当前非占位符模型标识，供能力缓存与上下文窗口更新共用。 */
function current_model(options: JsonRecord[] | undefined) {
  const id = options?.find((option) => option["id"] === "model")?.["currentValue"];
  return typeof id === "string" && !PLACEHOLDER_MODEL.test(id) ? id : undefined;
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
      return typeof id === "string" && !PLACEHOLDER_MODEL.test(id)
        ? [{ id, name: read_json_string(item["name"], id) }]
        : [];
    },
  );
}

export type AcpModelCapability = { levels?: ModelThinkingLevel[]; window?: number };
export type AcpCapabilityReader = {
  get_cached_model_capability(id: string): AcpModelCapability | undefined;
};

/** 追加请求已发出。旧请求确认收束后才允许释放挂起的 MCP 回包。 */
type Handoff = {
  next: Promise<JsonRecord>;
  ready: ReturnType<typeof Promise.withResolvers<void>>;
};

/** 一个 stdio 连接复用请求编号；供应商反向请求独立回复。 */
export class AcpClient {
  private append_supported = false; // 对端是否支持 _meta.antigravity.systemPrompt.append
  private list_supported = false; // 对端是否支持无副作用的 session/list 探活
  private audio_supported = false; // 对端是否支持 ACP audio 内容块
  private embedded_context_supported = false; // 对端是否支持 ACP resource 内联二进制资源块
  private readonly options = new Map<string, JsonRecord[]>(); // 各会话最新一次回执的 configOptions
  private readonly prompts = new Map<string, (update: JsonRecord) => void>(); // 每个会话的逻辑请求独占更新监听。

  /** 切换模型会替换可用思考档位，缓存必须跟随服务端回执；无档位模型显式缓存为仅 DEFAULT。 */
  private observe_options(sessionId: string, result: JsonRecord) {
    const options = records(result["configOptions"]);
    this.options.set(sessionId, options);
    const id = current_model(options);
    if (!id) return;
    const thought = find_thought_option(options);
    const levels = records(thought?.["options"])
      .map((o) => read_json_string(o["value"]).toUpperCase())
      .filter(is_model_thinking_level);
    this.observe(id, { levels: ["DEFAULT", ...levels] });
  }

  private next = 0; // 递增的 JSON-RPC 请求 ID
  private pending = new Map<number, ReturnType<typeof Promise.withResolvers<JsonRecord>>>(); // 在途 JSON-RPC 回调表
  private failure: unknown; // 管道不可逆故障，非空后拒绝后续调用
  private writable_error: unknown; // stdin 写入异常，宽限期内仍等待 stdout 排空末帧
  private close_timer: NodeJS.Timeout | undefined; // 写端故障后等待进程退出的兜底定时器
  private close_supported = false; // 对端是否支持 session/close 主动释放会话

  /** 接收分块的进程输出，保留退出诊断供失败回执使用。 */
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
      }
      // 丢弃超长未终止行，截断凭据前缀会使后续脱敏失效。
      if (stderr_line.length > MAX_STDERR_CHARS) discarded_line = true;
      if (discarded_line) stderr_line = "";
    });
    child.stdin.on("error", (error) => {
      if (this.writable_error) return;
      this.writable_error = error;
      // stdout 可能还带着最后一帧回执；close 事件排空管道后会先完成正常收尾并取消定时器。
      this.close_timer = setTimeout(() => this.fail(error), CLOSE_GRACE_MS).unref();
    });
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
    clearTimeout(this.close_timer);
    this.close_timer = undefined;
    if (this.failure) return;
    this.failure = error;
    for (const deferred of this.pending.values()) deferred.reject(error);
    this.pending.clear();
    // 协议失效的常驻进程必须退出，下一次请求才能重新握手。
    void this.process.close().catch(this.report);
  }
  /** 向子进程 stdin 写入单行 JSON-RPC 2.0 帧。 */
  private send(frame: object) {
    if (this.failure) throw this.failure;
    if (this.writable_error) throw this.writable_error;
    if (this.process.child.stdin.destroyed || this.process.child.stdin.writableEnded)
      throw create_provider_error("ACP connection closed");
    this.process.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  /** 更新、反向权限请求和请求回执共用一条标准输出。 */
  private receive(msg: JsonRecord) {
    if (this.failure) return;
    const method = msg["method"],
      id = msg["id"],
      params = record(msg["params"]);
    if (typeof method === "string") {
      if (method === "session/update") {
        const sessionId = params["sessionId"];
        if (typeof sessionId !== "string") return;
        this.prompts.get(sessionId)?.(record(params["update"]));
        return;
      }
      // 写端已关闭或出错时仍接收末帧与回执，但不再回复新的反向请求。
      if (
        this.writable_error ||
        this.process.child.stdin.destroyed ||
        this.process.child.stdin.writableEnded
      )
        return;
      if (id === undefined) return;
      if (method === "session/request_permission") {
        const tool_call = record(params["toolCall"]);
        const allow = is_bridge_tool_call(tool_call)
          ? records(params["options"]).find(
              (o) => o["kind"] === "allow_once" || o["optionId"] === "allow",
            )
          : undefined;
        if (!allow)
          this.report(
            create_provider_error(
              `ACP permission denied: ${read_json_string(tool_call["name"], "unknown")}`,
            ),
          );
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
      const code = error["code"];
      if (code === ACP_AUTH_REQUIRED_CODE) this.observe_auth("disconnected");
      const rate_limited = RATE_LIMIT.test(read_json_string(error["message"]));
      const failure =
        code === ACP_AUTH_REQUIRED_CODE
          ? new AppError("model.auth_required", {
              message:
                'Antigravity CLI is not signed in. Run "agy" or "agy acp --login" to sign in.',
            })
          : create_provider_error(
              error,
              rate_limited ? 429 : undefined,
              !rate_limited && typeof code === "number" && ACP_NON_RETRYABLE_CODES.has(code)
                ? { retryable: false }
                : undefined,
            );
      reply?.reject(failure);
    } else reply?.resolve(record(msg["result"]));
  }
  /** 发送 JSON-RPC 请求并挂起等待回执，按方法类型应用超时与取消信号。 */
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
  /** 发包前按握手声明拦截对端不支持的媒体块，避免旧版 agy 静默忽略。 */
  private assert_prompt_supported(prompt: readonly AcpPromptBlock[]) {
    if (!this.audio_supported && prompt.some((block) => block.type === "audio"))
      throw create_provider_error("Update Antigravity CLI to support audio input", undefined, {
        retryable: false,
      });
    if (!this.embedded_context_supported && prompt.some((block) => block.type === "resource"))
      throw create_provider_error("Update Antigravity CLI to support video input", undefined, {
        retryable: false,
      });
  }
  /** 握手声明宿主能力，仅在对端支持时主动释放单个会话。 */
  async initialize(version: string, signal: AbortSignal) {
    const result = await this.call(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "linguagacha", title: "LinguaGacha", version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      signal,
    );
    if (result["protocolVersion"] !== 1)
      throw create_provider_error("Unsupported ACP protocol version");
    const capabilities = record(result["agentCapabilities"]);
    const meta = record(capabilities["_meta"]);
    this.append_supported = record(record(meta["antigravity"])["systemPrompt"])["append"] === true;
    const prompt_capabilities = record(capabilities["promptCapabilities"]);
    this.audio_supported = prompt_capabilities["audio"] === true;
    this.embedded_context_supported = prompt_capabilities["embeddedContext"] === true;
    // ACP 以能力对象 `{}` 声明支持而非布尔值，非假即视为支持。
    const sessions = record(
      capabilities["sessionCapabilities"] ?? capabilities["session_capabilities"],
    );
    this.close_supported = Boolean(sessions["close"]);
    this.list_supported = Boolean(sessions["list"]);
  }
  /** 优先使用无副作用的会话列表探活，旧版 CLI 才创建临时会话。 */
  async check_auth(signal: AbortSignal) {
    if (this.list_supported) {
      await this.call("session/list", { cwd: this.process.cwd }, signal);
      this.observe_auth("connected");
      return;
    }
    const session = await this.new_session(signal);
    await this.close_session(session.sessionId).catch(this.report);
  }
  /** 创建 ACP 会话；工具由独占进程配置提供，会话层固定传空数组避免重复注册。 */
  async new_session(signal: AbortSignal, system = "") {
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
        mcpServers: [],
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
    const thought = find_thought_option(this.options.get(sessionId) ?? []);
    const thought_id = thought?.["id"];
    if (
      !thought ||
      typeof thought_id !== "string" ||
      !records(thought["options"]).some((option) => option["value"] === value)
    )
      throw create_provider_error(
        "Antigravity does not offer " + value + " thinking for " + model,
        undefined,
        { retryable: false },
      );
    if (thought["currentValue"] !== value) await set(thought_id, value);
  }
  /** 依次切换目录中的模型以收集各自真实的思考档位，单个模型异常不阻断列表。 */
  async probe_models(sessionId: string, models: readonly { id: string }[], signal: AbortSignal) {
    for (const { id } of models) {
      signal.throwIfAborted();
      if (current_model(this.options.get(sessionId)) === id) continue;
      try {
        const result = await this.call(
          "session/set_config_option",
          { sessionId, configId: "model", value: id },
          signal,
        );
        this.observe_options(sessionId, result);
      } catch (error) {
        if (signal.aborted || this.failure) throw error;
        if (error instanceof AppError && error.code === "model.auth_required") throw error;
      }
    }
  }

  /** 同一会话的追加请求沿用原监听和取消信号，只有最后一次回执结束生成。 */
  start_prompt(
    sessionId: string,
    initial_prompt: readonly AcpPromptBlock[],
    signal: AbortSignal,
    update: (chunk: AcpChunk) => void,
  ): AcpPromptHandle {
    signal.throwIfAborted();
    this.assert_prompt_supported(initial_prompt);
    if (this.prompts.has(sessionId))
      throw create_provider_error("ACP session prompt already active");

    const usage = empty_acp_usage();
    let last_total_tokens = 0;
    let context_used: number | undefined;
    let notice: AppError | undefined;
    let waiting = false; // 工具执行期间暂停模型空闲计时，交接仍有独立期限。
    let handoff: Handoff | undefined; // 仅在旧请求与接替请求同时在途时存在。

    const stop = new AbortController();
    const cancelled = AbortSignal.any([signal, stop.signal]);
    const grace = new AbortController(); // 取消后仍接收回执，宽限期结束才打断 RPC。
    let grace_timer: NodeJS.Timeout | undefined;
    const idle = setTimeout(() => {
      if (waiting) idle.refresh();
      else stop.abort(create_provider_error("Antigravity prompt timed out"));
    }, IDLE_MS);

    // 外部取消、超时和交接失败共用一次 session/cancel。
    const cancel = () => {
      handoff?.ready.reject(cancelled.reason);
      try {
        this.send({ method: "session/cancel", params: { sessionId } });
        grace_timer = setTimeout(() => grace.abort(cancelled.reason), CLOSE_GRACE_MS);
      } catch (error) {
        grace.abort(error);
      }
    };
    cancelled.addEventListener("abort", cancel, { once: true });

    const listener = (raw: JsonRecord) => {
      idle.refresh();
      if (raw["sessionUpdate"] === "usage_update") {
        const used = raw["used"];
        const size = raw["size"];
        const model = current_model(this.options.get(sessionId));
        if (model && typeof size === "number" && size > 0) this.observe(model, { window: size });
        // 初始化或切换模型可能报告零值，窗口读数取最后一次有效更新。
        if (typeof used === "number" && Number.isFinite(used) && used >= 1)
          context_used = Math.trunc(used);
        return;
      }
      const chunk = extract_acp_update_text(raw);
      if (!chunk || cancelled.aborted) return;
      const error = chunk.type === "text" && classify_acp_notice(chunk.text);
      if (error === "retry_noise") return;
      if (error) notice ??= error;
      else update(chunk);
    };
    this.prompts.set(sessionId, listener);

    // 所有成功返回的 RPC（含 cancelled）只在这里计量一次。
    const send = async (prompt: readonly AcpPromptBlock[], appended: boolean) => {
      const raw = await this.call("session/prompt", { sessionId, prompt }, grace.signal).catch(
        (error: unknown) => {
          // 断线、认证失败、限流与内部错误都不能证明对端拒绝了工具结果。
          if (
            appended &&
            error instanceof AppError &&
            error.diagnostic_context["provider_code"] === INVALID_PARAMS &&
            error.diagnostic_context["status"] !== 429
          )
            throw new AcpSteerRejectedError(error);
          throw error;
        },
      );
      const delta = normalize_acp_usage(record(raw["usage"]));
      add_acp_usage(usage, delta);
      last_total_tokens = delta.totalTokens;
      return raw;
    };

    const done = (async (): Promise<AcpPromptResult> => {
      try {
        let current = send(initial_prompt, false);
        let appended = false;
        for (;;) {
          const result = await current;
          cancelled.throwIfAborted();
          if (notice) {
            if (appended && notice.diagnostic_context["status"] === BAD_REQUEST)
              throw new AcpSteerRejectedError(notice);
            throw notice;
          }
          if (!handoff) {
            return {
              result,
              last_total_tokens,
              ...(context_used !== undefined && { context_used }),
            };
          }

          const reason = read_json_string(result["stopReason"]);
          if (reason !== "end_turn" && reason !== "stop")
            throw create_provider_error("Antigravity stopped: " + (reason || "unknown"));
          current = handoff.next;
          appended = true;
          handoff.ready.resolve();
          handoff = undefined;
        }
      } catch (error) {
        // 原请求先失败也要唤醒交接方，并在取消宽限内收完另一份可能带用量的回执。
        if (handoff) {
          stop.abort(error);
          await Promise.allSettled([handoff.next]);
        }
        throw cancelled.aborted ? cancelled.reason : error;
      } finally {
        clearTimeout(grace_timer);
        clearTimeout(idle);
        cancelled.removeEventListener("abort", cancel);
        this.prompts.delete(sessionId);
      }
    })();

    return {
      done,
      usage,
      /** 等待工具和恢复推理各自重新计算空闲时间。 */
      set_tool_wait(paused) {
        waiting = paused;
        idle.refresh();
      },
      /** 只等待旧请求确认交接。接替请求的终态仍由 done 交付。 */
      steer: async (blocks) => {
        cancelled.throwIfAborted();
        if (this.prompts.get(sessionId) !== listener)
          throw create_provider_error("ACP prompt closed");
        if (handoff) throw create_provider_error("ACP prompt handoff already in progress");
        this.assert_prompt_supported(blocks);

        const ready = Promise.withResolvers<void>();
        const next = send(blocks, true);
        handoff = { next, ready };
        const timer = setTimeout(
          () => stop.abort(create_provider_error("ACP prompt handoff timed out")),
          RPC_TIMEOUT_MS,
        );
        // 接替请求可能先于旧请求返回错误，此时不能等旧请求自行结束。
        void next.catch((error: unknown) => {
          if (handoff?.next === next) stop.abort(error);
        });
        try {
          await ready.promise;
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /** 收集普通单次请求的更新与最终回执，取消只作用于当前会话。 */
  async prompt(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    signal: AbortSignal,
    update: (chunk: AcpChunk) => void,
  ): Promise<AcpPromptResult> {
    return await this.start_prompt(sessionId, prompt, signal, update).done;
  }

  /** 清除本地配置缓存，并按对端能力请求释放会话。 */
  async close_session(sessionId: string) {
    this.options.delete(sessionId);
    if (!this.close_supported) return;
    await this.call("session/close", { sessionId });
  }
}
