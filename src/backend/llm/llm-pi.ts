import {
  type AssistantMessageEventStream,
  type Context,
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

import { get_model_request_format, type EffectiveModelRequest } from "../../domain/model";

import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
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

/** 首次原生请求时索引 SDK 声明的协议，后续请求复用同一份目录。 */
function index_native_providers() {
  return new Map(
    builtinProviders().map((provider) => [
      provider.id,
      { provider, apis: new Set(provider.getModels().map((model) => model.api)) },
    ]),
  );
}
let native_providers: ReturnType<typeof index_native_providers> | undefined;

// Pi provider 身份只用于 adapter 与模型集合注册，项目策略直接使用 protocol。
export type PiApi = Exclude<ModelRequestSnapshot["protocol"], "sakura">;
const ANTHROPIC_FALLBACK_MAX_TOKENS = 64_000; // 缺少模型规格时仍满足 Messages API 必填上限

/** 共用选项沿用 Pi 正式类型，协议专属字段只在对应请求分支写入。 */
type OneShotOptions = SimpleStreamOptions &
  Pick<OpenAICompletionsOptions, "reasoningEffort"> &
  Pick<AnthropicOptions, "interleavedThinking">;

type OneShotStream = (
  model: PiModel<PiApi>,
  context: Context,
  options?: OneShotOptions,
) => AssistantMessageEventStream;

/** 调用方可覆盖显示身份与容量，缺省容量沿用统一模型规格，协议字段由本模块补齐。 */
type PiModelSettings = Readonly<{
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  fallbackMaxTokens?: number; // 只在调用方和模型规格均未提供容量时使用
  input: PiModel<PiApi>["input"];
}>;

/** 消费调用方唯一解析的能力，构造 Pi 模型与当前请求思考等级。 */
export function resolve_pi_model(
  snapshot: ModelRequestSnapshot,
  capability: ResolvedModelCapability,
  settings: PiModelSettings,
): {
  model: PiModel<PiApi>;
  thinkingLevel: PiModelThinkingLevel;
  stream: ProviderStreams["stream"];
  streamSimple: ProviderStreams["streamSimple"];
} {
  const transport = resolve_pi_transport(snapshot);
  const thinking_level = resolve_pi_thinking_level(
    snapshot.thinking_level,
    capability.available_thinking_levels,
  );
  const compat = {
    // Responses 省略 `strict` 时服务端默认按严格模式补齐 `required`，补偿 Pi 默认关闭 `supportsStrictMode`。
    ...(transport.api === "openai-responses" ? { supportsStrictMode: true } : {}),
    ...capability.compat,
    // Pi 1.6 默认仅在 api.openai.com 启用 developer，产品对所有 Chat Completions 固定使用 system。
    ...(transport.api === "openai-completions" ? { supportsDeveloperRole: false } : {}),
  };
  // `DEFAULT` 与 Responses 自定义 `reasoning` 由最终载荷决定思考，载荷阶段无法撤销历史中的 effort 标记。
  if (
    snapshot.thinking_level === "DEFAULT" ||
    (transport.api === "openai-responses" && Object.hasOwn(snapshot.extra_body, "reasoning"))
  )
    Reflect.deleteProperty(compat, "supportsMidConvoEffort"); // SDK 缺省即关闭
  const model: PiModel<PiApi> = {
    id: snapshot.endpoint.model_id,
    name: settings.name,
    provider: transport.provider,
    api: transport.api,
    baseUrl: snapshot.endpoint.base_url,
    reasoning: capability.reasoning,
    ...(capability.thinking_level_map === undefined
      ? {}
      : { thinkingLevelMap: { ...capability.thinking_level_map } }),
    input: settings.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: settings.contextWindow ?? capability.context_window ?? 0,
    maxTokens: settings.maxTokens ?? capability.max_tokens ?? settings.fallbackMaxTokens ?? 0,
    ...(Object.keys(compat).length === 0 ? {} : { compat }),
  };
  return {
    model,
    thinkingLevel: thinking_level,
    stream: transport.stream,
    streamSimple: transport.streamSimple,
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
  model: PiModel<PiApi>;
  context: Context;
  options: OneShotOptions;
  stream: OneShotStream;
} {
  const generation = resolve_one_shot_generation_options(snapshot);
  const resolved = resolve_pi_model(snapshot, capability, {
    name: snapshot.model_id,
    // Anthropic 要求 max_tokens：显式值冻结总 ceiling，自动值使用模型规格或未知模型回退。
    ...(snapshot.protocol !== "anthropic-messages"
      ? {}
      : generation.maxTokens === undefined
        ? { fallbackMaxTokens: ANTHROPIC_FALLBACK_MAX_TOKENS }
        : { maxTokens: generation.maxTokens }),
    input: ["text"],
  });
  // Chat Completions 保持既有 payload；Responses 直接使用 Pi 的原生 Items 与 store:false 契约。
  const model: PiModel<PiApi> =
    resolved.model.api === "openai-completions"
      ? {
          ...resolved.model,
          compat: {
            ...resolved.model.compat,
            supportsStore: false,
            maxTokensField: "max_tokens",
          },
        }
      : resolved.model;
  // 原生适配器用 streamSimple 转换档位；OpenAI 直接调用以保留自动输出上限语义。
  const simple_stream =
    snapshot.protocol === "google-generative-ai" ||
    snapshot.protocol === "google-vertex" ||
    snapshot.protocol === "anthropic-messages" ||
    model.api === "mistral-conversations";
  const options: OneShotOptions = {
    apiKey: snapshot.api_key || "no_key_required",
    ...(snapshot.session_id ? { sessionId: snapshot.session_id } : {}),
    cacheRetention: "none",
    headers: { ...snapshot.headers },
    maxRetries: 0,
    signal,
    ...generation,
    ...(resolved.model.reasoning && resolved.thinkingLevel !== "off"
      ? simple_stream
        ? { reasoning: resolved.thinkingLevel }
        : { reasoningEffort: resolved.thinkingLevel }
      : {}),
    ...(snapshot.protocol === "anthropic-messages" ? { interleavedThinking: false } : {}),
    onPayload: (payload, active_model) => {
      const format = get_model_request_format(snapshot.protocol);
      const result = apply_request_overrides(
        snapshot,
        apply_message_content(payload, format, messages, capability.request),
        {
          compat: active_model.compat,
          request: capability.request,
          one_shot_signal: signal,
        },
      );
      if (
        messages.some((message) => Array.isArray(message.content)) &&
        Buffer.byteLength(JSON.stringify(result)) > LLM_REQUEST_MAX_BYTES
      )
        throw new AppError("request.validation_failed", {
          message: "Request exceeds 64 MB.",
          public_details: { field: "messages" },
          diagnostic_context: { reason: "request_too_large" },
        });
      on_effective_model?.(
        describe_effective_model_request(
          payload,
          result,
          active_model,
          format,
          resolved.thinkingLevel === "off" ? "DEFAULT" : snapshot.thinking_level,
        ),
      );
      return result;
    },
  };
  const provider_stream = simple_stream ? resolved.streamSimple : resolved.stream;
  return {
    model,
    context: build_pi_context(snapshot, messages),
    options,
    stream: (active_model, context, active_options) =>
      provider_stream(active_model, normalizeContext(context), active_options),
  };
}

const PI_ADAPTERS = {
  "openai-completions": { provider: "openai-compatible", load: openAICompletionsApi },
  "openai-responses": { provider: "openai", load: openAIResponsesApi },
  "anthropic-messages": { provider: "anthropic", load: anthropicMessagesApi },
  "google-generative-ai": { provider: "google", load: googleGenerativeAIApi },
  "google-vertex": { provider: "google-vertex", load: googleVertexApi },
  "mistral-conversations": { provider: "mistral", load: mistralConversationsApi },
} as const;

/** 目录公布的协议走原生包装，额外开放的协议使用同一供应商身份调用通用适配器。 */
function resolve_pi_transport(
  snapshot: ModelRequestSnapshot,
): ProviderStreams & { api: PiApi; provider: string } {
  const protocol = get_model_request_format(snapshot.protocol);
  if (protocol === "antigravity-acp") throw new AppError("runtime.internal_invariant");
  const api = protocol === "sakura" ? "openai-completions" : protocol;
  const adapter = PI_ADAPTERS[api];
  const id = snapshot.provider_id_pi;
  if (id !== "") {
    native_providers ??= index_native_providers();
    const native = native_providers.get(id);
    if (native?.apis.has(api))
      return {
        api,
        provider: id,
        stream: native.provider.stream,
        streamSimple: native.provider.streamSimple,
      };
  }
  return { api, provider: id || adapter.provider, ...adapter.load() };
}

/** 保留现有 OneShot 提示词语义：Google 把 system 当首条 user，其余协议单独传 system。 */
function build_pi_context(snapshot: ModelRequestSnapshot, messages: LLMMessage[]): Context {
  const system_prompt = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n\n");
  const user_messages = messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content.trim()
        : message.content.filter((part) => part.type === "text"),
    )
    .filter((content) => typeof content !== "string" || content.length > 0)
    .map((content) => ({ role: "user" as const, content, timestamp: 0 }));

  if (snapshot.protocol === "google-generative-ai" || snapshot.protocol === "google-vertex") {
    const google_messages =
      system_prompt === ""
        ? user_messages
        : [{ role: "user" as const, content: system_prompt, timestamp: 0 }, ...user_messages];
    assert_non_empty_messages(google_messages.length, snapshot.protocol);
    return { messages: google_messages };
  }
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

/** 空提示词在发起远端请求前按 API 格式语义转为稳定校验错误。 */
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
