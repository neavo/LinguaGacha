import {
  type AssistantMessageEventStream,
  type Context,
  getOpenCodeSessionHeaders,
  mergeHeaders,
  normalizeContext,
  type Model as PiModel,
  type ModelThinkingLevel as PiModelThinkingLevel,
  type ProviderStreams,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";
import type { AnthropicOptions } from "@earendil-works/pi-ai/api/anthropic-messages";

import {
  NO_KEY_REQUIRED,
  is_google_protocol,
  type ModelProtocol,
  type EffectiveModelRequest,
} from "../../domain/model";

import { AppError } from "../../shared/error";
import {
  LLM_REQUEST_MAX_BYTES,
  resolve_one_shot_generation_options,
  type ModelRequestSnapshot,
} from "./llm-request";
import { apply_request_overrides, describe_effective_model_request } from "./llm-payload";
import type { LLMMessage } from "./llm-types";
import { apply_message_content } from "./llm-content";
import { resolve_pi_thinking_level, type ResolvedModelCapability } from "./model-capability";

const ANTHROPIC_FALLBACK_MAX_TOKENS = 64_000; // 缺少模型规格时仍满足 Messages API 必填上限

/** 共用选项沿用 Pi 正式类型，协议专属字段只在对应请求分支写入。 */
type OneShotOptions = SimpleStreamOptions &
  Pick<OpenAICompletionsOptions, "reasoningEffort"> &
  Pick<AnthropicOptions, "interleavedThinking">;

/** 规范化后的单次流式请求执行函数。 */
type OneShotStream = (
  model: PiModel<ModelProtocol>,
  context: Context,
  options?: OneShotOptions,
) => AssistantMessageEventStream;

/** 调用方可覆盖显示身份与容量，缺省容量沿用统一模型规格，协议字段由本模块补齐。 */
type PiModelSettings = Readonly<{
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  fallbackMaxTokens?: number; // 只在调用方和模型规格均未提供容量时使用
  input: PiModel<ModelProtocol>["input"];
  one_shot?: boolean; // 单次无历史请求关闭会话内 effort，并对 Chat Completions 保持既有载荷约定
}>;

/** 消费调用方唯一解析的能力，构造 Pi 模型与当前请求思考等级。 */
export function resolve_pi_model(
  snapshot: ModelRequestSnapshot,
  capability: ResolvedModelCapability,
  settings: PiModelSettings,
): {
  model: PiModel<ModelProtocol>;
  thinkingLevel: PiModelThinkingLevel;
  stream: ProviderStreams["stream"];
  streamSimple: ProviderStreams["streamSimple"];
} {
  const api = snapshot.protocol;
  if (api === "antigravity-acp") throw new AppError("runtime.internal_invariant"); // ACP 由本机 CLI 托管，不经 Pi HTTP 适配器
  const adapter = PI_ADAPTERS[api];
  const streams = adapter.load();

  const thinking_level = resolve_pi_thinking_level(
    snapshot.thinking_level,
    capability.available_thinking_levels,
  );
  const compat = {
    // Responses 省略 `strict` 时服务端默认按严格模式补齐 `required`，补偿 Pi 默认关闭 `supportsStrictMode`。
    ...(api === "openai-responses" ? { supportsStrictMode: true } : {}),
    ...capability.compat,
    // Pi 1.6 默认仅在 api.openai.com 启用 developer，产品对所有 Chat Completions 固定使用 system。
    ...(api === "openai-completions"
      ? {
          supportsDeveloperRole: false,
          // Chat Completions 单次请求保持既有 payload；Responses 直接使用 Pi 的原生 Items 与 store:false 契约。
          ...(settings.one_shot ? { supportsStore: false, maxTokensField: "max_tokens" } : {}),
        }
      : {}),
  };
  // 单次请求、`DEFAULT` 与 Responses 自定义 `reasoning` 均由最终顶层载荷表达思考，不启用会话内 effort 标记。
  if (
    settings.one_shot ||
    snapshot.thinking_level === "DEFAULT" ||
    (api === "openai-responses" && Object.hasOwn(snapshot.extra_body, "reasoning"))
  )
    Reflect.deleteProperty(compat, "supportsMidConvoEffort"); // SDK 缺省即关闭
  const model: PiModel<ModelProtocol> = {
    id: snapshot.endpoint.model_id,
    name: settings.name,
    provider: snapshot.provider_id_pi || adapter.provider, // 自定义供应商缺 Pi 标识时回退协议默认标识
    api,
    baseUrl: snapshot.endpoint.base_url,
    reasoning: capability.reasoning,
    ...(capability.thinking_level_map === undefined
      ? {}
      : { thinkingLevelMap: { ...capability.thinking_level_map } }),
    input: settings.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: settings.contextWindow ?? capability.context_window ?? 0,
    maxTokens: settings.maxTokens ?? capability.max_tokens ?? settings.fallbackMaxTokens ?? 0,
    ...(capability.max_request_bytes === undefined
      ? {}
      : { inputLimits: { maxRequestBytes: capability.max_request_bytes } }),
    ...(Object.keys(compat).length === 0 ? {} : { compat }),
  };
  // 每次派发按当前分支生成会话头。用户配置优先，SDK 临时注入的请求头不进入产品请求。
  // 重试由调用方统一调度，确保每次失败都能记录。
  const configure =
    (method: "stream" | "streamSimple"): ProviderStreams["streamSimple"] =>
    (active, context, options) =>
      streams[method](active, context, {
        ...options,
        headers:
          mergeHeaders(getOpenCodeSessionHeaders(active, options?.sessionId), snapshot.headers) ??
          {},
        maxRetries: 0,
      });
  return {
    model,
    thinkingLevel: thinking_level,
    stream: configure("stream"),
    streamSimple: configure("streamSimple"),
  };
}

/** 组装一次 OneShot Pi 请求；应用级超时仍由 LLMClient 独立拥有。 */
export function resolve_one_shot_pi_request(
  snapshot: ModelRequestSnapshot,
  messages: LLMMessage[],
  signal: AbortSignal,
  capability: ResolvedModelCapability,
  on_effective_model?: (model: EffectiveModelRequest) => void,
): {
  model: PiModel<ModelProtocol>;
  context: Context;
  options: OneShotOptions;
  stream: OneShotStream;
} {
  const protocol = snapshot.protocol;
  const generation = resolve_one_shot_generation_options(snapshot); // 单次请求的温度与输出上限覆写
  const { model, thinkingLevel, stream, streamSimple } = resolve_pi_model(snapshot, capability, {
    name: snapshot.model_id,
    // Anthropic 必填 max_tokens：显式批量上限优先，其次用户配置的模型最大输出，最后回退目录规格或默认值。
    ...(protocol !== "anthropic-messages"
      ? {}
      : generation.maxTokens !== undefined
        ? { maxTokens: generation.maxTokens }
        : capability.agent_config.max_output_tokens > 0
          ? { maxTokens: capability.agent_config.max_output_tokens }
          : { fallbackMaxTokens: ANTHROPIC_FALLBACK_MAX_TOKENS }),
    input: ["text"],
    one_shot: true,
  });
  // 原生适配器用 streamSimple 转换档位；OpenAI 直接调用以保留自动输出上限语义。
  const simple_stream =
    is_google_protocol(protocol) ||
    protocol === "anthropic-messages" ||
    protocol === "mistral-conversations";
  const options: OneShotOptions = {
    apiKey: snapshot.api_key || NO_KEY_REQUIRED,
    ...(snapshot.session_id ? { sessionId: snapshot.session_id } : {}),
    cacheRetention: "none", // 单次无历史请求不复用提示词缓存
    signal,
    ...generation,
    ...(model.reasoning && thinkingLevel !== "off"
      ? simple_stream
        ? { reasoning: thinkingLevel }
        : { reasoningEffort: thinkingLevel }
      : {}),
    ...(protocol === "anthropic-messages" ? { interleavedThinking: false } : {}), // 单次无工具调用关闭交错思考 beta
    onPayload: (payload, active_model) => {
      const result = apply_request_overrides(
        snapshot,
        apply_message_content(payload, protocol, messages, capability.request),
        {
          compat: active_model.compat,
          request: capability.request,
          one_shot_signal: signal,
        },
      );
      // 含多模态块时校验编码后的最终载荷体积，防止大媒体超出 64 MB 请求上限。
      if (
        messages.some((message) => Array.isArray(message.content)) &&
        Buffer.byteLength(JSON.stringify(result)) > LLM_REQUEST_MAX_BYTES
      )
        throw new AppError("request.validation_failed", {
          message: "Request exceeds 64 MB.",
          public_details: { field: "messages" },
          diagnostic_context: { reason: "request_too_large" },
        });
      // 思考等级被能力裁为 off 时不把未生效的配置档位当作 SDK 基准，由最终载荷决定上报结果。
      on_effective_model?.(
        describe_effective_model_request(
          payload,
          result,
          active_model,
          protocol,
          thinkingLevel === "off" ? "DEFAULT" : snapshot.thinking_level,
        ),
      );
      return result;
    },
  };
  const provider_stream = simple_stream ? streamSimple : stream;
  return {
    model,
    context: build_pi_context(snapshot, messages),
    options,
    stream: (active_model, context, active_options) =>
      provider_stream(active_model, normalizeContext(context), active_options),
  };
}

// 按传输协议懒加载对应的 Pi 原生适配器与默认上游供应商标识。
const PI_ADAPTERS = {
  "openai-completions": { provider: "openai-compatible", load: openAICompletionsApi },
  "openai-responses": { provider: "openai", load: openAIResponsesApi },
  "anthropic-messages": { provider: "anthropic", load: anthropicMessagesApi },
  "google-generative-ai": { provider: "google", load: googleGenerativeAIApi },
  "google-vertex": { provider: "google-vertex", load: googleVertexApi },
  "mistral-conversations": { provider: "mistral", load: mistralConversationsApi },
} as const;

/** 保留现有 OneShot 提示词语义：Google 把 system 当首条 user，其余协议单独传 system。 */
function build_pi_context(snapshot: ModelRequestSnapshot, messages: LLMMessage[]): Context {
  const system_prompt = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n\n");
  const user_messages = messages
    .filter((message) => message.role === "user")
    .map(
      (message) =>
        typeof message.content === "string"
          ? message.content.trim()
          : message.content.filter((part) => part.type === "text"), // 媒体块延后至 apply_message_content 按协议编码
    )
    .filter((content) => typeof content !== "string" || content.length > 0)
    .map((content) => ({ role: "user" as const, content, timestamp: 0 }));

  if (is_google_protocol(snapshot.protocol)) {
    const google_messages =
      system_prompt === ""
        ? user_messages
        : [{ role: "user" as const, content: system_prompt, timestamp: 0 }, ...user_messages];
    assert_non_empty_messages(google_messages.length, snapshot.protocol);
    return { messages: google_messages };
  }
  // Anthropic Messages 要求至少包含一条 user 消息，其余非 Google 协议允许仅含 system。
  if (snapshot.protocol === "anthropic-messages") {
    assert_non_empty_messages(user_messages.length, snapshot.protocol);
  } else {
    assert_non_empty_messages(
      user_messages.length + (system_prompt === "" ? 0 : 1),
      snapshot.protocol,
    );
  }
  return {
    ...(system_prompt === "" ? {} : { systemPrompt: system_prompt }),
    messages: user_messages,
  };
}

/** 空提示词在发起远端请求前按协议语义转为稳定校验错误。 */
function assert_non_empty_messages(
  count: number,
  protocol: ModelRequestSnapshot["protocol"],
): void {
  if (count > 0) return;
  throw new AppError("request.validation_failed", {
    public_details: { field: "messages" },
    diagnostic_context: { protocol, reason: "empty_messages" },
  });
}
