import { is_google_protocol, type EffectiveModelRequest } from "../../domain/model";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import { is_json_record, read_json_record, read_json_integer } from "../../domain/json";

import { to_log_error, type LogError } from "../../shared/error";
import {
  build_model_request_snapshot,
  read_request_connection,
  read_request_timeout_ms,
  requires_jpeg_request_images,
  type ModelRequestSnapshot,
} from "./llm-request";
import { resolve_one_shot_pi_request } from "./llm-pi";
import { resolve_connection_capability, type ModelProviderCatalogReader } from "./model-capability";
import type { PiModelCatalogReader } from "./pi-model-catalog";
import type { LLMMessage, LLMRequestBody, LLMClientPort, LLMRequestResult } from "./llm-types";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { AppError } from "../../shared/error";
import { observe_chatgpt_request } from "./chatgpt-request";

import type { AcpService } from "../acp/acp-service";

/** 将单张非 JPEG 图片透明转为发送用 Base64 JPEG，复用宿主转码与缓存。 */
export type ImageToJpegConverter = (
  image: Readonly<{ type: "image"; data: string; mimeType: string }>,
  signal: AbortSignal,
) => Promise<string>;

/** 构造 OneShot LLMClient 所需的依赖注入项。 */
interface LLMClientOptions {
  providers: ModelProviderCatalogReader;
  acp?: Pick<AcpService, "complete_one_shot">;
  auth?: Pick<ChatGPTAuthService, "bind" | "resolve">;
  convertImageToJpeg?: ImageToJpegConverter; // 可选 WebP 发送副本转码回调，命中 Vercel 网关时透明启用
  userAgent: string; // 由应用元信息层注入，LLMClient 不读取 version.txt
  catalog: PiModelCatalogReader;
}

// Google 的提示词拦截和生成终态共用这些安全原因，各自还有独立的原因。
const GOOGLE_SAFETY_REASONS = [
  "SAFETY",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
  "MODEL_ARMOR",
] as const;
const GOOGLE_CONTENT_REFUSAL_REASONS = [...GOOGLE_SAFETY_REASONS, "RECITATION", "SPII"] as const;
const GOOGLE_PROMPT_BLOCK_REASONS: ReadonlySet<string> = new Set([
  ...GOOGLE_SAFETY_REASONS,
  "JAILBREAK",
]);
// SDK 将内容拒绝与网络故障都归为 `error`，原始原因必须按协议识别。
const CONTENT_REFUSAL_REASONS: Readonly<
  Partial<Record<AssistantMessage["api"], readonly string[]>>
> = {
  "openai-completions": ["content_filter"],
  "openai-responses": ["incomplete.content_filter"],
  "anthropic-messages": ["refusal", "sensitive"],
  "google-generative-ai": GOOGLE_CONTENT_REFUSAL_REASONS,
  "google-vertex": GOOGLE_CONTENT_REFUSAL_REASONS,
};

/** Backend 进程内 OneShot LLM 入口，拥有总时限、取消和结果归一。 */
export class LLMClient implements LLMClientPort {
  /** 注入供应商目录、能力目录与可选认证/ACP 服务。 */
  public constructor(private readonly options: LLMClientOptions) {}

  /** 只汇总本次推理的 HTTP 事实，供批量调度器判断供应商冷却。 */
  public async request(
    body: LLMRequestBody,
    signal: AbortSignal,
    on_effective_model?: (model: EffectiveModelRequest) => void,
  ): Promise<LLMRequestResult> {
    const base_fetch = globalThis.fetch;
    let http_response: HttpResponseInfo | undefined;
    // 拦截底层 HTTP 响应以记录状态码与 Retry-After，不改变响应流本身。
    const request_fetch: typeof fetch = async (input, init) => {
      const response = await base_fetch(input, init);
      http_response = read_http_response(response);
      return response;
    };
    const result = await this.execute(body, signal, request_fetch, on_effective_model);
    return { ...result, ...http_response };
  }

  /** 解析模型快照，将取消、总时限和 Pi 终态收敛为请求结果。 */
  private async execute(
    body: LLMRequestBody,
    signal: AbortSignal,
    request_fetch: typeof fetch,
    on_effective_model?: (model: EffectiveModelRequest) => void,
  ): Promise<LLMRequestResult> {
    if (signal.aborted) return empty_llm_result({ cancelled: true });
    let snapshot: ModelRequestSnapshot | undefined;
    const deadline = new AbortController();
    const request_signal = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), read_request_timeout_ms(body.config_snapshot));
    try {
      const record = read_json_record(body.model);
      const { providers, catalog, userAgent } = this.options;
      const connection = read_request_connection(record, providers.resolve(record["provider"]));
      // ACP 自行管理单次请求，不读取 Pi 模型目录。
      const capability =
        connection.protocol === "antigravity-acp"
          ? undefined
          : resolve_connection_capability(
              connection,
              record["agent"],
              catalog.read(),
              providers.overrides,
            );
      snapshot = build_model_request_snapshot(record, connection, {
        user_agent: capability?.request?.user_agent ?? userAgent,
        session_id: body.run_id,
      });
      if (capability === undefined) {
        if (!this.options.acp) throw new AppError("runtime.internal_invariant");
        on_effective_model?.({
          model_id: snapshot.model_id,
          thinking_level: snapshot.thinking_level,
        });
        return await this.options.acp.complete_one_shot(snapshot, body.messages, request_signal);
      }
      const messages = await prepare_request_messages(
        snapshot,
        body.messages,
        request_signal,
        this.options.convertImageToJpeg,
      );
      const request = resolve_one_shot_pi_request(
        snapshot,
        messages,
        request_signal,
        capability,
        on_effective_model,
      );
      request.options.fetch = request_fetch;
      let prompt_blocked = false;
      if (is_google_protocol(request.model.api)) {
        request.options.onProviderStreamEvent = (event) => {
          prompt_blocked ||= is_google_prompt_block(event);
        };
      }
      // Pi SDK 会吞掉 onPayload 抛出的异常，外层提前捕获 AppError 以保留确定性非重试诊断。
      let payload_error: AppError | null = null;
      const on_payload = request.options.onPayload;
      request.options.onPayload = async (payload, model) => {
        try {
          return await on_payload?.(payload, model);
        } catch (error) {
          if (error instanceof AppError) payload_error = error;
          throw error;
        }
      };
      const observation = snapshot.auth === "siwc" ? observe_chatgpt_request(request_fetch) : null;
      if (observation !== null) {
        if (this.options.auth === undefined) throw new AppError("model.auth_required");
        const auth = await this.options.auth.resolve(
          body.auth_session ?? this.options.auth.bind(),
          request_signal,
        );
        if (auth.apiKey === undefined) throw new AppError("model.auth_required");
        request.options.apiKey = auth.apiKey;
        Object.assign(request.options, observation.options);
      }
      const stream = request.stream(request.model, request.context, request.options);
      for await (const _event of stream) {
        // Pi 的 `result()` 只等待终态。及时消费增量事件，避免长输出在队列中积压。
      }
      const message = await stream.result();
      if (deadline.signal.aborted) return empty_llm_result({ timeout: true }); // 同时取消时以总时限为准
      if (signal.aborted) return empty_llm_result({ cancelled: true });
      if (payload_error !== null)
        return empty_llm_result({
          request_error: build_llm_error(payload_error, snapshot, body, message),
          retryable: false,
        });
      const failure = observation?.failure();
      if (failure)
        return empty_llm_result({
          request_error: build_llm_error(failure.error, snapshot, body, message),
          retryable: failure.retryable,
        });

      return normalize_pi_result(snapshot, message, body, prompt_blocked);
    } catch (error) {
      if (deadline.signal.aborted) return empty_llm_result({ timeout: true });
      if (signal.aborted) return empty_llm_result({ cancelled: true });
      // 透传 429 冷却事实，并将非供应商错误或显式不可重试错误标为 retryable=false。
      return empty_llm_result({
        request_error: build_llm_error(error, snapshot, body),
        ...(error instanceof AppError && error.diagnostic_context["status"] === 429
          ? {
              http_status: 429,
              http_received_at: Date.now(),
              ...(typeof error.diagnostic_context["retry_after_ms"] === "number"
                ? { retry_after_ms: error.diagnostic_context["retry_after_ms"] }
                : {}),
            }
          : {}),
        ...(error instanceof AppError &&
        (error.code !== "model.provider_failed" || error.diagnostic_context["retryable"] === false)
          ? { retryable: false }
          : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 仅在向 Vercel 网关发送 WebP 时透明转为 JPEG，避免网关转成 PNG 放大请求体且不修改原消息。 */
async function prepare_request_messages(
  snapshot: ModelRequestSnapshot,
  messages: LLMMessage[],
  signal: AbortSignal,
  convert?: ImageToJpegConverter,
): Promise<LLMMessage[]> {
  if (
    !convert ||
    !requires_jpeg_request_images({
      provider: snapshot.provider_id_pi || snapshot.provider,
      baseUrl: snapshot.endpoint.base_url,
    })
  ) {
    return messages;
  }
  const has_webp = messages.some(
    (message) =>
      message.role === "user" &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image" && part.mime_type === "image/webp"),
  );
  if (!has_webp) return messages; // 不含 WebP 时直接复用原引用，避免纯文本与 JPEG 请求额外分配
  const converted: LLMMessage[] = []; // 浅拷贝消息数组，确保不修改调用方持有的原始消息对象
  for (const message of messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) {
      converted.push(message);
      continue;
    }
    const content = [];
    for (const part of message.content) {
      if (part.type === "image" && part.mime_type === "image/webp") {
        const data = await convert(
          { type: "image", data: part.data, mimeType: part.mime_type },
          signal,
        );
        content.push({ type: "image" as const, mime_type: "image/jpeg", data });
      } else {
        content.push(part);
      }
    }
    converted.push({ role: "user", content });
  }
  return converted;
}

/** 从单次 HTTP 响应中提取的状态与重试等待信息。 */
type HttpResponseInfo = Pick<
  LLMRequestResult,
  "http_status" | "http_received_at" | "retry_after_ms"
>;

/** 每个响应整体替换上一次的事实，冷却时间从收到该响应时算起。 */
function read_http_response(response: Response): HttpResponseInfo {
  const received_at = Date.now();
  const raw = response.headers.get("retry-after")?.trim() ?? "";
  const delay = /^\d+$/.test(raw)
    ? Number(raw) * 1000
    : /^(?:[A-Za-z]{3,9}, |[A-Za-z]{3} )/.test(raw)
      ? Date.parse(raw) - received_at
      : NaN;
  return {
    http_status: response.status,
    http_received_at: received_at,
    ...(Number.isFinite(delay) && delay > 0 ? { retry_after_ms: delay } : {}),
  };
}

/** Google 可以只返回提示词拦截信息，此时 Pi 没有候选终止原因。 */
function is_google_prompt_block(event: unknown): boolean {
  if (!is_json_record(event) || !is_json_record(event["promptFeedback"])) return false;
  const reason = event["promptFeedback"]["blockReason"];
  return typeof reason === "string" && GOOGLE_PROMPT_BLOCK_REASONS.has(reason);
}

/** 明确的内容拒绝进入内容处理，其余 Pi 请求失败继续交由调度器恢复。 */
function normalize_pi_result(
  snapshot: ModelRequestSnapshot,
  message: AssistantMessage,
  body: LLMRequestBody,
  prompt_blocked: boolean,
): LLMRequestResult {
  const finish_error = read_finish_error(message, prompt_blocked);
  if (
    finish_error === undefined &&
    (message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      message.stopReason === "pending")
  ) {
    return empty_llm_result({
      request_error: build_llm_error(
        new Error(message.errorMessage ?? "Provider request did not complete normally."),
        snapshot,
        body,
        message,
      ),
    });
  }
  const response_think = message.content
    .filter((block) => block.type === "thinking")
    .map((block) => block.thinking)
    .join("")
    .trim();
  const usage = normalize_usage(message);
  return {
    response_think,
    response_result: finish_error === undefined ? contentText(message.content, "").trim() : "",
    ...usage,
    usage_complete: false, // SDK 会为缺失用量补零，归一结果无法证明原始回执完整。
    cancelled: false,
    timeout: false,
    ...(finish_error === undefined
      ? {}
      : {
          response_error: build_llm_error(finish_error, snapshot, body, message),
        }),
  };
}

/** 统一把 Pi usage 归一为输入、思考和输出三个互斥口径。 */
function normalize_usage(
  message: AssistantMessage,
): Pick<LLMRequestResult, "input_tokens" | "reasoning_tokens" | "output_tokens"> {
  // 兼容接口可能返回数字字符串，逐项归一后才能安全累计用量。
  const input_tokens = read_usage_tokens(message.usage.input);
  const cache_read_tokens = read_usage_tokens(message.usage.cacheRead);
  const cache_write_tokens = read_usage_tokens(message.usage.cacheWrite);
  const provider_output_tokens = read_usage_tokens(message.usage.output);
  const reasoning_tokens = Math.min(
    provider_output_tokens,
    read_usage_tokens(message.usage.reasoning),
  );
  return {
    input_tokens: input_tokens + cache_read_tokens + cache_write_tokens,
    reasoning_tokens,
    output_tokens: provider_output_tokens - reasoning_tokens,
  };
}

/** 缺失或不可用统计按零计入已知用量，不影响响应正文的处理。 */
function read_usage_tokens(value: unknown): number {
  return Math.max(0, read_json_integer(value, 0));
}

/** 只识别协议内的明确拒绝值，宽泛或未知原因保留请求失败语义。 */
function read_finish_error(message: AssistantMessage, prompt_blocked: boolean): string | undefined {
  const reason = message.rawStopReason;
  const refused =
    reason === undefined
      ? prompt_blocked && message.stopReason === "error"
      : CONTENT_REFUSAL_REASONS[message.api]?.includes(reason);
  if (refused) {
    return message.errorMessage ?? "供应商拒绝生成当前内容。";
  }
  if (message.stopReason === "length") {
    return "供应商返回长度截断。";
  }
  if (message.stopReason === "toolUse") {
    return "供应商返回工具调用，当前任务不支持。";
  }
  return undefined;
}

/** 失败只附加安全的模型、work-unit 定位与已取得的 SDK 终态。 */
function build_llm_error(
  error: unknown,
  snapshot: ModelRequestSnapshot | undefined,
  body: LLMRequestBody,
  message?: AssistantMessage,
): LogError {
  return to_log_error(error, {
    ...(error instanceof AppError ? error.diagnostic_context : {}),
    ...(message === undefined
      ? {}
      : {
          api: message.api,
          stopReason: message.stopReason,
          ...(message.rawStopReason === undefined ? {} : { rawStopReason: message.rawStopReason }),
        }),
    ...(snapshot && { provider: snapshot.provider, protocol: snapshot.protocol }),
    ...(snapshot?.model_id && { model_id: snapshot.model_id }),
    run_id: body.run_id,
    work_unit_id: body.work_unit_id,
  });
}

/** 所有无结果分支共用完整默认值，调用方无需猜测缺失布尔字段。 */
function empty_llm_result(overrides: Partial<LLMRequestResult> = {}): LLMRequestResult {
  return {
    response_think: "",
    response_result: "",
    input_tokens: 0,
    reasoning_tokens: 0,
    output_tokens: 0,
    cancelled: false,
    timeout: false,
    usage_complete: false,
    ...overrides,
  };
}
