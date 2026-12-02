import type { ModelProviderCatalogReader } from "../model/model-provider-catalog";
import type { AcpCapabilityReader } from "../acp/acp-client";
import type { AcpService } from "../acp/acp-service";
import type {
  ProviderStreams,
  Model as PiModel,
  ModelThinkingLevel as PiModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";

import type { JsonRecord } from "../../domain/json";
import {
  get_model_access,
  Model,
  normalize_model_selection,
  type AgentModelUsage,
} from "../../domain/model";
import * as AppErrors from "../../shared/error";
import { read_model_request_snapshot, type ModelRequestIdentity } from "../llm/llm-request";
import { apply_request_overrides } from "../llm/llm-payload";
import { resolve_model_capability, resolve_pi_thinking_level } from "../llm/model-capability";
import type { PiModelIndex } from "../llm/pi-model-index";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import { resolve_pi_model, type PiApi } from "../llm/llm-pi";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import { observe_chatgpt_request } from "../llm/chatgpt-request";
import { read_config_model_records, resolve_model_for_usage } from "../model/model-config-resolver";

// 工具用途映射到原有持久化字段，保留用户已保存的模型选择。
const AGENT_MODEL_SELECTION_KEYS = {
  batch_translation: "agent_batch_translation",
  media: "agent_media",
} as const;

/** 主控使用生效配置。固定用途读取保存配置。副本隔离嵌套请求参数。 */
export function resolve_agent_model(
  config: JsonRecord,
  agent_model: Model,
  usage: AgentModelUsage,
  providers?: ModelProviderCatalogReader,
): Model | null {
  if (usage === "agent") return Model.from_json(agent_model.to_json(), agent_model.id);
  const model_id = normalize_model_selection(config["model_selection"])[
    AGENT_MODEL_SELECTION_KEYS[usage]
  ];
  if (model_id === null) return Model.from_json(agent_model.to_json(), agent_model.id);
  const raw = read_config_model_records(config).find((item) => item["id"] === model_id);
  if (raw === undefined) return null;
  return Model.from_json(structuredClone(raw), model_id, providers?.resolve(raw["provider"]));
}

/** 批量工具降级只调整本次副本，不影响其它功能用途。 */
export function resolve_agent_batch_model(
  config: JsonRecord,
  agent_model: Model,
  usage: AgentModelUsage,
  catalog: PiModelIndex,
  thinking_downgrade: boolean,
  providers?: ModelProviderCatalogReader,
  acp?: AcpCapabilityReader,
): Model {
  const model = resolve_agent_model(config, agent_model, usage, providers);
  if (model === null) throw new AppErrors.AppError("model.not_found");
  if (!thinking_downgrade) return model;
  // 按升序查找第一个显式等级，跳过表示平台默认策略的 `DEFAULT`。
  const level = resolve_model_capability(
    model,
    catalog,
    providers,
    acp,
  ).available_thinking_levels.find((candidate) => candidate !== "DEFAULT");
  if (level === undefined) return model;
  return Model.from_json({ ...model.to_json(), thinking: { level } }, model.id);
}

/** 把当前统一请求快照注册到 Pi 模型集合。 */
export function register_agent_model(
  models: MutableModels,
  config: JsonRecord,
  identity: Pick<ModelRequestIdentity, "user_agent">,
  catalog: PiModelCatalogReader,
  providers?: ModelProviderCatalogReader,
  auth?: Pick<ChatGPTAuthService, "bind" | "resolve">,
  acp?: { service: AcpService; chat_id: string },
): {
  model: PiModel<PiApi>;
  thinkingLevel: PiModelThinkingLevel;
  model_config: Model;
} {
  const configured_model = resolve_model_for_usage(config, "agent", providers);
  if (configured_model === null) throw new AppErrors.AppError("model.not_found");
  const capability = resolve_model_capability(
    configured_model,
    catalog.read(),
    providers,
    acp?.service,
  );
  const snapshot = read_model_request_snapshot(
    configured_model.to_json(),
    {
      user_agent: identity.user_agent,
    },
    providers?.resolve(configured_model.provider),
  );
  const api_key = snapshot.api_key || "no_key_required";
  const configured_name = configured_model.name.trim();
  if (snapshot.protocol === "antigravity-acp") {
    if (!acp) throw new AppErrors.AppError("runtime.internal_invariant");
    const model: PiModel<"antigravity-acp"> = {
      id: snapshot.model_id,
      name: configured_name || snapshot.model_id,
      provider: "antigravity-acp",
      api: "antigravity-acp",
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: capability.agent_limits.context_window,
      maxTokens: capability.agent_limits.max_output_tokens,
    };
    const stream = acp.service.streams.stream(snapshot.thinking_level, acp.chat_id);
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
    name: configured_name || snapshot.model_id,
    contextWindow: capability.agent_limits.context_window,
    maxTokens: capability.agent_limits.max_output_tokens,
    input: ["text", "image"],
  });
  const provider_name = `LinguaGacha ${pi.model.provider}`;
  // 供应商身份随当前 SDK 分支取得，模型注册快照只提供固定请求头。
  // 两种认证方式均在最终 onPayload 应用产品策略，再合并用户扩展。
  const configured_stream: ProviderStreams["streamSimple"] = (active_model, context, options) =>
    pi.streamSimple(active_model, context, {
      ...options,
      apiKey: api_key,
      headers: snapshot.headers,
      onPayload: (payload, active_model) =>
        apply_request_overrides(snapshot, payload, {
          compat: active_model.compat,
          request: capability.request,
        }),
    });
  if (get_model_access(snapshot) === "chatgpt") {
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
                throw new Error(`${error.diagnostic_context["status"] ?? 503}: ${error.message}`, {
                  cause: error,
                });
              throw error;
            });
          const observation = observe_chatgpt_request(options?.fetch);
          const source = stream(active_model, context, {
            ...options,
            ...credential,
            ...observation.options,
            maxRetries: 0,
            headers: snapshot.headers,
            onPayload: (payload, model) =>
              apply_request_overrides(snapshot, payload, {
                compat: model.compat,
                request: capability.request,
              }),
          });
          return (async function* () {
            for await (const event of source) {
              const failure = observation.failure();
              if (event.type === "error" && failure !== null) {
                yield {
                  ...event,
                  error: {
                    ...event.error,
                    errorMessage: [
                      failure.error.diagnostic_context["status"] ??
                        (failure.retryable ? 503 : undefined),
                      failure.error.diagnostic_context["provider_code"],
                      failure.error.message,
                    ]
                      .filter((part) => part !== undefined)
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
            // 请求派发时由应用认证服务解析凭据，SDK 传入的旧 apiKey 不参与解析。
            resolve: async ({ signal }) => ({
              auth: await auth.resolve(session_id, signal),
              source: "ChatGPT",
            }),
          },
        },
        api: {
          stream: authenticated_stream(pi.stream),
          streamSimple: authenticated_stream(pi.streamSimple),
        },
      }),
    );
  } else {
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
  const model = models.getModel(pi.model.provider, pi.model.id) as PiModel<PiApi> | undefined;
  if (model === undefined) {
    throw new AppErrors.AppError("runtime.internal_invariant", {
      diagnostic_context: {
        reason: "agent_registered_model_missing",
        provider: pi.model.provider,
        model_id: snapshot.model_id,
      },
    });
  }
  // 保留产品等级供后续批量调用解析，SDK 等级单独供会话运行使用。
  return {
    model,
    thinkingLevel: pi.thinkingLevel,
    model_config: configured_model,
  };
}
