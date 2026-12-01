import type { AcpCapabilityReader } from "../acp/acp-client";
import {
  getSupportedThinkingLevels,
  type ModelThinkingLevel as PiModelThinkingLevel,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";

import {
  MODEL_THINKING_LEVELS,
  get_provider_rule,
  type Model,
  type ModelRequestPolicy,
  type ModelThinkingLevel,
} from "../../domain/model";
import {
  AGENT_COMPACTION_RESERVE_TOKENS,
  DEFAULT_MODEL_AGENT_CONFIG,
  normalize_model_agent_config,
  type ModelAgentConfig,
  type ModelAgentLimits,
} from "../../domain/model-agent";
import { resolve_model_endpoint } from "../../domain/model-endpoint";
import type { PiCatalogModel, PiModelIndex } from "./pi-model-index";

/** 模型容量规格缺失时的安全运行容量；不据模型名猜测规格。 */
const FALLBACK_AGENT_LIMITS: ModelAgentLimits = Object.freeze({
  context_window: 256_000,
  max_output_tokens: 32_000,
});
/** 自动输出档位的上下文分界；产品规则只影响自动值，不限制用户显式值。 */
const LARGE_CONTEXT_WINDOW_THRESHOLD = 500_000;
const SMALL_AUTOMATIC_OUTPUT_LIMIT = 32_000;
const LARGE_AUTOMATIC_OUTPUT_LIMIT = 64_000;

/** 产品等级到 Pi 等级的唯一投影，未进入该表的值不会发给 adapter。 */
const PRODUCT_TO_PI_LEVEL = {
  OFF: "off",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  XHIGH: "xhigh",
  MAX: "max",
} as const satisfies Record<Exclude<ModelThinkingLevel, "DEFAULT">, PiModelThinkingLevel>;

/** 请求入口共用的能力快照，产品请求策略与 SDK 兼容字段分别消费。 */
export type ResolvedModelCapability = Readonly<{
  agent_config: ModelAgentConfig; // 可持久化的用户配置，0 保留自动语义。
  agent_limits: ModelAgentLimits; // 合并产品策略与用户配置后的运行容量。
  available_thinking_levels: readonly ModelThinkingLevel[];
  context_window: number | null; // 模型规格；缺少证据时为 null。
  max_tokens: number | null; // 模型最大输出规格，独立于 Agent 自动输出档位。
  reasoning: boolean;
  thinking_level_map?: ThinkingLevelMap;
  compat?: PiCatalogModel["compat"];
  request?: ModelRequestPolicy; // 随本次能力解析固定，由载荷层应用。
}>;

type ModelCapabilityInput = Pick<Model, "provider" | "protocol" | "api_url" | "model_id" | "agent">;

/** 设置、OneShot 和 Agent 共用同一次目录匹配得到的容量与请求能力。 */
export function resolve_model_capability(
  model: ModelCapabilityInput,
  catalog: PiModelIndex,
  acp?: AcpCapabilityReader,
): ResolvedModelCapability {
  if (model.protocol === "antigravity-acp") {
    const cached = acp?.get_cached_model_capability(model.model_id);
    const context_window = cached?.window ?? 1_048_576;
    const agent = resolve_agent_limits(
      model.agent,
      resolve_automatic_agent_limits(context_window, LARGE_AUTOMATIC_OUTPUT_LIMIT),
    );
    return {
      agent_config: agent.config,
      agent_limits: agent.limits,
      available_thinking_levels: cached?.levels ?? ["DEFAULT", "LOW", "MEDIUM", "HIGH", "XHIGH"],
      context_window,
      max_tokens: null,
      reasoning: true,
    };
  }
  const endpoint = resolve_model_endpoint(
    model.api_url,
    model.protocol,
    model.model_id,
    model.provider,
  );
  const model_id = endpoint.model_id;
  const rule = get_provider_rule(model.provider);
  const catalog_provider = rule.catalog_provider ?? rule.pi_provider;
  const matches = catalog.match_models(model_id);
  // 容量允许按别名聚合；思考能力只采用 Pi 目录中供应商和完整型号均相同的记录。
  const entry = matches.find((item) => item.provider === catalog_provider && item.id === model_id);
  const compat =
    entry?.api === model.protocol ||
    (entry?.api === "azure-openai-responses" && model.protocol === "openai-responses")
      ? entry.compat
      : undefined;
  const context_window = maximum_positive_integer(
    matches.map((catalog_model) => catalog_model.contextWindow),
  );
  const max_tokens = maximum_positive_integer(
    matches.map((catalog_model) => catalog_model.maxTokens),
  );
  const automatic_agent_limits = resolve_automatic_agent_limits(context_window, max_tokens);
  const agent = resolve_agent_limits(model.agent, automatic_agent_limits);
  return {
    agent_config: agent.config,
    agent_limits: agent.limits,
    available_thinking_levels: resolve_available_thinking_levels(entry, endpoint.base_url),
    context_window,
    max_tokens,
    reasoning: entry?.reasoning ?? false,
    ...(entry?.thinkingLevelMap === undefined
      ? {}
      : { thinking_level_map: entry.thinkingLevelMap }),
    ...(compat === undefined ? {} : { compat }),
    ...(model.protocol === "openai-responses" && rule.responses_policy
      ? { request: rule.responses_policy }
      : {}),
  };
}

/** 配置归一化时修正失效等级；请求阶段不再隐式调整等级。 */
export function adjust_model_thinking_level(
  current_level: ModelThinkingLevel,
  available_levels: readonly ModelThinkingLevel[],
): ModelThinkingLevel {
  if (available_levels.includes(current_level)) return current_level;
  const requested_index = MODEL_THINKING_LEVELS.indexOf(current_level);
  for (let index = requested_index - 1; index > 0; index -= 1) {
    const candidate = MODEL_THINKING_LEVELS[index];
    if (candidate !== undefined && candidate !== "OFF" && available_levels.includes(candidate))
      return candidate;
  }
  return available_levels.find((level) => level !== "DEFAULT" && level !== "OFF") ?? "DEFAULT";
}

/** 只把可用且被产品暴露的等级投影为 Pi 值。 */
export function resolve_pi_thinking_level(
  level: ModelThinkingLevel,
  available_levels: readonly ModelThinkingLevel[],
): PiModelThinkingLevel {
  // `DEFAULT` 映射为 Pi 的内部占位值，最终控制字段由请求快照决定。
  return level !== "DEFAULT" && available_levels.includes(level)
    ? PRODUCT_TO_PI_LEVEL[level]
    : "off";
}

/** 把供应商明确发送的档位映射回产品等级。 */
export function resolve_product_thinking_level(
  effort: string,
  map: ThinkingLevelMap | undefined,
): ModelThinkingLevel | undefined {
  const value = effort.toLowerCase();
  if (value === "none" || value === "off") return "OFF";
  for (const level of MODEL_THINKING_LEVELS) {
    if (level === "DEFAULT") continue;
    const pi_level = PRODUCT_TO_PI_LEVEL[level];
    if (map?.[pi_level]?.toLowerCase() === value) return level;
  }
  return MODEL_THINKING_LEVELS.find(
    (level) => level !== "DEFAULT" && level.toLowerCase() === value,
  );
}

/** Pi 决定显式挡位；产品另提供沿用供应商默认的选项。 */
function resolve_available_thinking_levels(
  entry: PiCatalogModel | undefined,
  base_url: string,
): readonly ModelThinkingLevel[] {
  if (!entry?.reasoning) return ["DEFAULT"];
  const supported = getSupportedThinkingLevels({
    ...entry,
    baseUrl: base_url,
    name: entry.name ?? entry.id,
    input: [...(entry.input ?? ["text"])],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  return MODEL_THINKING_LEVELS.filter(
    (level) => level === "DEFAULT" || supported.includes(PRODUCT_TO_PI_LEVEL[level]),
  );
}

/** 根据已解析的模型容量应用产品的自动输出上限规则。 */
function resolve_automatic_agent_limits(
  context_window: number | null,
  model_max_tokens: number | null,
): ModelAgentLimits {
  if (context_window === null || model_max_tokens === null) return FALLBACK_AGENT_LIMITS;
  const product_max_tokens =
    context_window < LARGE_CONTEXT_WINDOW_THRESHOLD
      ? SMALL_AUTOMATIC_OUTPUT_LIMIT
      : LARGE_AUTOMATIC_OUTPUT_LIMIT;
  return {
    context_window,
    max_output_tokens: Math.min(model_max_tokens, product_max_tokens),
  };
}

/** 过滤 Pi catalog 中无效容量，剩余值按全局能力聚合规则取最大值。 */
function maximum_positive_integer(values: readonly number[]): number | null {
  const valid_values = values.filter((value) => Number.isSafeInteger(value) && value > 0);
  return valid_values.length === 0 ? null : Math.max(...valid_values);
}

/** 合并用户显式 Agent 容量与自动容量，并确保压缩预留始终可用。 */
function resolve_agent_limits(
  value: ModelAgentConfig,
  automatic: ModelAgentLimits,
): { config: ModelAgentConfig; limits: ModelAgentLimits } {
  const parsed_config = normalize_model_agent_config(value).config;
  const context_window =
    parsed_config.context_window === 0 ? automatic.context_window : parsed_config.context_window;
  const requested_max_output_tokens =
    parsed_config.max_output_tokens === 0
      ? automatic.max_output_tokens
      : parsed_config.max_output_tokens;
  const available_output_tokens = context_window - AGENT_COMPACTION_RESERVE_TOKENS;
  if (available_output_tokens <= 0) {
    return { config: { ...DEFAULT_MODEL_AGENT_CONFIG }, limits: automatic };
  }
  const max_output_tokens = Math.min(requested_max_output_tokens, available_output_tokens);
  return {
    config:
      parsed_config.max_output_tokens !== 0 && max_output_tokens !== requested_max_output_tokens
        ? { ...parsed_config, max_output_tokens }
        : parsed_config,
    limits: { context_window, max_output_tokens },
  };
}
