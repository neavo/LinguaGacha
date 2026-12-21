import type { AcpCapabilityReader } from "../acp/acp-client";
import type { AcpService } from "../acp/acp-service";
import type {
  ProviderStreams,
  Model as PiModel,
  ModelThinkingLevel as PiModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";

import { read_json_string, type JsonRecord } from "../../domain/json";
import {
  adjust_model_thinking_level,
  is_model_thinking_level,
  type ModelConfig,
  type ModelProtocol,
  type ModelThinkingLevel,
  NO_KEY_REQUIRED,
  normalize_model_selection,
  type AgentModelUsage,
} from "../../domain/model";
import { is_dedicated_translation_model } from "../../domain/model-provider";
import type { AgentChatModelBinding } from "../../shared/agent";
import * as AppErrors from "../../shared/error";
import {
  build_model_request_snapshot,
  read_request_connection,
  type ModelRequestIdentity,
} from "../llm/llm-request";
import { apply_request_overrides } from "../llm/llm-payload";
import {
  resolve_connection_capability,
  resolve_model_capability,
  resolve_pi_thinking_level,
  type ModelProviderCatalogReader,
} from "../llm/model-capability";
import type { PiModelIndex } from "../llm/pi-model-index";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import { resolve_pi_model } from "../llm/llm-pi";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { observe_chatgpt_request } from "../llm/chatgpt-request";
import { find_runtime_model_by_id, resolve_model_for_usage } from "../model/model-config-resolver";

// 工具用途映射到持久化模型选择字段，保留用户已保存的模型选择。
const AGENT_MODEL_SELECTION_KEYS = {
  batch_translation: "agent_batch_translation",
  media: "agent_media",
} as const;

/** 主控使用生效配置。固定用途读取保存配置。调用方将本轮快照作为只读配置。 */
export function resolve_agent_model(
  config: JsonRecord,
  agent_model: ModelConfig,
  usage: AgentModelUsage,
  providers: ModelProviderCatalogReader,
): ModelConfig | null {
  if (usage === "agent") return agent_model;
  const model_id = normalize_model_selection(config["model_selection"])[
    AGENT_MODEL_SELECTION_KEYS[usage]
  ];
  if (model_id === null) return agent_model;
  return find_runtime_model_by_id(config, model_id, providers);
}

/** 批量工具降级只调整本次副本，不影响其它功能用途。 */
export function resolve_agent_batch_model(
  config: JsonRecord,
  agent_model: ModelConfig,
  usage: AgentModelUsage,
  catalog: PiModelIndex,
  thinking_downgrade: boolean,
  providers: ModelProviderCatalogReader,
  acp?: AcpCapabilityReader,
  options?: { fallback_dedicated_translation?: boolean },
): ModelConfig {
  const resolved = resolve_agent_model(config, agent_model, usage, providers);
  if (resolved === null) throw new AppErrors.AppError("model.not_found");
  // 专用纯文本翻译模型只接受逐行翻译协议；通用批量请求命中时回退主控后再应用思考降级。
  const model =
    options?.fallback_dedicated_translation === true &&
    usage === "batch_translation" &&
    is_dedicated_translation_model(resolved)
      ? agent_model
      : resolved;
  if (!thinking_downgrade) return model;
  // 按升序查找第一个显式等级，跳过表示平台默认策略的 `DEFAULT`。
  const level = resolve_model_capability(
    model,
    catalog,
    providers,
    acp,
  ).available_thinking_levels.find((candidate) => candidate !== "DEFAULT");
  if (level === undefined) return model;
  return { ...model, thinking: { level } };
}

/** 校验并解析对话级主控模型选择请求；点选当前已绑模型且未传等级时沿用当前对话等级。 */
export function resolve_agent_model_binding(
  request: JsonRecord,
  config: JsonRecord,
  catalog: PiModelIndex,
  providers: ModelProviderCatalogReader,
  current: AgentChatModelBinding | null,
  acp?: AcpCapabilityReader,
): {
  binding: AgentChatModelBinding;
  protocol: ModelProtocol;
} {
  const raw_id = request["entry_id"];
  if (typeof raw_id !== "string" || raw_id.trim() === "") {
    throw new AppErrors.AppError("request.validation_failed");
  }
  let requested_level: ModelThinkingLevel | undefined;
  if (Object.hasOwn(request, "thinking_level")) {
    const level = request["thinking_level"];
    if (!is_model_thinking_level(level)) throw new AppErrors.AppError("request.validation_failed");
    requested_level = level;
  }
  const model = find_runtime_model_by_id(config, raw_id.trim(), providers);
  if (model === null) throw new AppErrors.AppError("model.not_found");
  const capability = resolve_model_capability(model, catalog, providers, acp);
  if (
    requested_level !== undefined &&
    !capability.available_thinking_levels.includes(requested_level)
  ) {
    throw new AppErrors.AppError("request.validation_failed");
  }
  const base_level = current?.id === model.id ? current.thinkingLevel : model.thinking.level; // 切回当前已选模型且未显式指定等级时保留对话原等级
  const thinkingLevel =
    requested_level ??
    adjust_model_thinking_level(base_level, capability.available_thinking_levels);
  return {
    binding: { id: model.id, thinkingLevel },
    protocol: model.protocol,
  };
}

/** 按对话绑定解析主控模型，连接与参数实时取自最新配置；绑定缺失或已删除时回退全局默认。 */
function resolve_agent_primary_model(
  config: JsonRecord,
  binding: AgentChatModelBinding | null,
  catalog: PiModelIndex,
  providers: ModelProviderCatalogReader,
  acp?: AcpCapabilityReader,
) {
  const bound = binding === null ? null : find_runtime_model_by_id(config, binding.id, providers);
  const base = bound ?? resolve_model_for_usage(config, "agent", providers);
  if (base === null) throw new AppErrors.AppError("model.not_found");
  const connection = read_request_connection(base, providers.resolve(base.provider));
  const capability = resolve_connection_capability(
    connection,
    base.agent,
    catalog,
    providers.overrides,
    acp,
  );
  // 已删除的绑定不能把对话等级带给回退模型。
  const level = adjust_model_thinking_level(
    bound && binding ? binding.thinkingLevel : base.thinking.level,
    capability.available_thinking_levels,
  );
  return { model: { ...base, thinking: { level } }, capability, connection };
}

/** 把当前统一请求快照注册到 Pi 模型集合。 */
export function register_agent_model(
  models: MutableModels,
  config: JsonRecord,
  identity: Pick<ModelRequestIdentity, "user_agent">,
  catalog: PiModelCatalogReader,
  providers: ModelProviderCatalogReader,
  auth?: Pick<ChatGPTAuthService, "bind" | "resolve">,
  acp?: { service: AcpService; chat_id: string; read_history_boundary: () => symbol },
  binding: AgentChatModelBinding | null = null,
): {
  model: PiModel<ModelProtocol>;
  thinkingLevel: PiModelThinkingLevel;
  model_config: ModelConfig;
} {
  const {
    model: configured_model,
    capability,
    connection,
  } = resolve_agent_primary_model(config, binding, catalog.read(), providers, acp?.service);
  const snapshot = build_model_request_snapshot(configured_model, connection, {
    user_agent: capability.request?.user_agent ?? identity.user_agent,
  });
  if (snapshot.protocol === "antigravity-acp") {
    if (!acp) throw new AppErrors.AppError("runtime.internal_invariant");
    // ACP 由本机 Antigravity CLI 托管执行，注册轻量本地模型对象与占位认证。
    const model: PiModel<"antigravity-acp"> = {
      id: snapshot.model_id,
      name: snapshot.model_id,
      provider: "antigravity-acp",
      api: "antigravity-acp",
      baseUrl: "",
      reasoning: capability.reasoning,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: capability.agent_limits.context_window,
      maxTokens: capability.agent_limits.max_output_tokens,
    };
    const stream = acp.service.streams.stream(
      snapshot.thinking_level,
      acp.chat_id,
      acp.read_history_boundary,
    );
    models.setProvider(
      createProvider({
        id: model.provider,
        name: "Antigravity",
        baseUrl: "",
        models: [model],
        api: { stream, streamSimple: stream },
        auth: {
          apiKey: {
            name: "Antigravity CLI",
            resolve: async () => ({ auth: { apiKey: "local" }, source: "Antigravity CLI" }),
          },
        },
      }),
    );
    return {
      model,
      thinkingLevel: resolve_pi_thinking_level(
        snapshot.thinking_level,
        capability.available_thinking_levels,
      ),
      model_config: configured_model,
    };
  }
  const pi = resolve_pi_model(snapshot, capability, {
    name: snapshot.model_id,
    contextWindow: capability.agent_limits.context_window,
    maxTokens: capability.agent_limits.max_output_tokens,
    input: ["text", "image"],
  });
  const provider_name = `LinguaGacha ${pi.model.provider}`; // 隔离注册表命名空间，避免覆盖 Pi 内置供应商
  // 供应商身份随当前 SDK 分支取得，模型注册快照只提供固定请求头。
  // 两种认证方式均在最终 onPayload 应用产品策略，再合并用户扩展。
  const onPayload = (payload: unknown, active_model: PiModel<string>) =>
    apply_request_overrides(snapshot, payload, {
      compat: active_model.compat,
      request: capability.request,
    });
  if (snapshot.auth === "siwc") {
    if (auth === undefined) throw new AppErrors.AppError("model.auth_required");
    const session_id = auth.bind();
    const authenticated_stream =
      (stream: ProviderStreams["streamSimple"]): ProviderStreams["streamSimple"] =>
      (active_model, context, options) =>
        lazyStream(active_model, async () => {
          // 压缩或 SDK 重试可能传回旧 apiKey，真实派发点重新解析并覆盖它。
          const credential = await auth
            .resolve(session_id, options?.signal)
            .catch((error: unknown) => {
              // SDK 的重试入口消费 AssistantMessage；只把已分类的临时故障映射为其标准信号。
              if (
                error instanceof AppErrors.AppError &&
                error.diagnostic_context["retryable"] === true
              )
                throw new Error(
                  `${read_json_string(error.diagnostic_context["status"], "503")}: ${error.message}`,
                  {
                    cause: error,
                  },
                );
              throw error;
            });
          const observation = observe_chatgpt_request(options?.fetch);
          const source = stream(active_model, context, {
            ...options,
            ...credential,
            ...observation.options,
            maxRetries: 0, // 由 `Harness` 统一重试，确保每次失败都能进入请求日志。
            headers: snapshot.headers,
            onPayload,
          });
          // 将观测到的 HTTP 状态与供应商错误码拼入 errorMessage，供 Pi 的 isRetryableAssistantError 识别重试。
          return (async function* () {
            for await (const event of source) {
              const failure = observation.failure();
              if (event.type === "error" && failure !== null) {
                const status = read_json_string(
                  failure.error.diagnostic_context["status"],
                  failure.retryable ? "503" : "",
                );
                const provider_code = read_json_string(
                  failure.error.diagnostic_context["provider_code"],
                );
                yield {
                  ...event,
                  error: {
                    ...event.error,
                    errorMessage: [
                      status || undefined,
                      provider_code || undefined,
                      failure.error.message,
                    ]
                      .filter((part): part is string => part !== undefined)
                      .join(": "),
                  },
                };
              } else yield event;
            }
          })();
        });
    models.setProvider(
      createProvider({
        id: pi.model.provider,
        name: "ChatGPT",
        baseUrl: pi.model.baseUrl,
        models: [pi.model],
        auth: {
          apiKey: {
            name: "ChatGPT",
            check: async () => ({ type: "oauth", source: "ChatGPT" }),
            // 实际凭据在 `authenticated_stream` 派发点统一解析并覆盖旧 `apiKey`，避免每次请求重复解析两次。
            resolve: async () => ({ auth: {}, source: "ChatGPT" }),
          },
        },
        api: {
          stream: authenticated_stream(pi.stream),
          streamSimple: authenticated_stream(pi.streamSimple),
        },
      }),
    );
  } else {
    const api_key = snapshot.api_key || NO_KEY_REQUIRED;
    const configured_stream: ProviderStreams["streamSimple"] = (active_model, context, options) =>
      pi.streamSimple(active_model, context, {
        ...options,
        apiKey: api_key,
        maxRetries: 0, // 由 `Harness` 统一重试，确保每次失败都能进入请求日志。
        headers: snapshot.headers,
        onPayload,
      });
    models.setProvider(
      createProvider({
        id: pi.model.provider,
        name: provider_name,
        baseUrl: pi.model.baseUrl,
        models: [pi.model],
        auth: {
          apiKey: {
            name: provider_name,
            resolve: async () => ({ auth: { apiKey: api_key }, source: "LinguaGacha" }),
          },
        },
        api: { stream: configured_stream, streamSimple: configured_stream },
      }),
    );
  }
  // 保留产品等级供后续批量调用解析，SDK 等级单独供会话运行使用。
  return {
    model: pi.model,
    thinkingLevel: pi.thinkingLevel,
    model_config: configured_model,
  };
}
