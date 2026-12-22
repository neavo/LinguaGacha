import { valid_compat } from "./pi-model-index";
import type { AcpCapabilityReader } from "../acp/acp-client";
import {
  getSupportedThinkingLevels,
  type ModelThinkingLevel as PiModelThinkingLevel,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";

import {
  MODEL_THINKING_LEVELS,
  is_dedicated_translation_model,
  type ModelConfig,
  type ModelProtocol,
  type ModelRequestPolicy,
  type ModelThinkingLevel,
  type ProviderCatalogEntry,
} from "../../domain/model";
import {
  AGENT_COMPACTION_RESERVE_TOKENS,
  DEFAULT_MODEL_AGENT_CONFIG,
  normalize_model_agent_config,
  type ModelAgentConfig,
  type ModelAgentLimits,
} from "../../domain/model-agent";
import type { JsonValue } from "../../domain/json";
import type { ModelRequestSnapshot } from "./llm-request";
import { resolve_model_endpoint } from "../../domain/model-endpoint";
import type { PiCatalogModel, PiModelIndex } from "./pi-model-index";
import { is_first_party_pi_provider } from "./pi-providers";

/** 来自 `builtin/providers/overrides.json` 的单条模型能力覆写规则。 */
export type ModelCapabilityOverrideRule = Readonly<{
  match: {
    provider?: string;
    protocol?: ModelProtocol;
    host?: string;
    model?: string | readonly string[];
  };
  reasoning?: boolean;
  context_window?: number;
  max_tokens?: number;
  thinking_level_map?: ThinkingLevelMap;
  compat?: PiCatalogModel["compat"];
  request?: ModelRequestPolicy;
}>;

/** 后端只读供应商目录端口；由 backend/model 实现，避免 llm 反向依赖模型配置服务。 */
export type ModelProviderCatalogReader = Readonly<{
  list(): readonly ProviderCatalogEntry[];
  get(id: unknown): ProviderCatalogEntry | undefined;
  resolve(id: unknown): ProviderCatalogEntry;
  overrides: readonly ModelCapabilityOverrideRule[];
}>;

/** 模型容量规格缺失时的安全运行容量；不据模型名猜测规格。 */
const FALLBACK_AGENT_LIMITS: ModelAgentLimits = Object.freeze({
  context_window: 256_000,
  max_output_tokens: 32_000,
});
const ACP_MANAGED_CONTEXT_WINDOW = 500_000; // 为应用在 agy 约 512K 静默压缩前生成摘要留出余量。
// 自动输出档位的上下文分界；产品规则只影响自动值，不限制用户显式值。
const LARGE_CONTEXT_WINDOW_THRESHOLD = 500_000; // 大上下文阈值
const SMALL_AUTOMATIC_OUTPUT_LIMIT = 32_000; // 常规上下文自动输出上限
const LARGE_AUTOMATIC_OUTPUT_LIMIT = 64_000; // 大上下文自动输出上限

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
  max_request_bytes?: number; // 目录声明的单次请求字节上限（优先同供应商，原厂原生协议可继承）
  request?: ModelRequestPolicy; // 随本次能力解析固定，由载荷层应用。
}>;

/** 能力解析所需的最小模型字段子集。 */
type ModelCapabilityInput = Pick<
  ModelConfig,
  "provider" | "protocol" | "api_url" | "model_id" | "agent"
>;

/** 按配置查询能力，设置页允许端点尚未填写完整。 */
export function resolve_model_capability(
  model: ModelCapabilityInput,
  catalog: PiModelIndex,
  providers: Pick<ModelProviderCatalogReader, "resolve" | "overrides">,
  acp?: AcpCapabilityReader,
): ResolvedModelCapability {
  const { provider, protocol, api_url, model_id, agent } = model;
  const { auth, provider_id_pi } = providers.resolve(provider);
  const endpoint = resolve_model_endpoint(api_url, protocol, model_id, auth);
  return resolve_connection_capability(
    { provider, protocol, provider_id_pi, endpoint },
    agent,
    catalog,
    providers.overrides,
    acp,
  );
}

/** 能力匹配只需要供应商、协议和端点，不读取认证信息。 */
export function resolve_connection_capability(
  model: Pick<ModelRequestSnapshot, "provider" | "protocol" | "provider_id_pi" | "endpoint">,
  agent_config: JsonValue | undefined,
  catalog: PiModelIndex,
  overrides: readonly ModelCapabilityOverrideRule[],
  acp?: AcpCapabilityReader,
): ResolvedModelCapability {
  const { protocol, endpoint, provider_id_pi } = model;
  const model_id = endpoint.model_id; // Vertex 按短名匹配，ACP 保留配置中的模型 ID。
  const is_acp = protocol === "antigravity-acp";
  const cached = is_acp ? acp?.get_cached_model_capability(model_id) : undefined;
  const matches =
    is_acp || is_dedicated_translation_model(model) ? [] : catalog.match_models(model_id); // 专用翻译模型不继承同名云端规格。
  // 先按完整型号查找本供应商，避免别名命中覆盖自身的协议配置。
  const own_entry = provider_id_pi
    ? matches.find((item) => item.provider === provider_id_pi && item.id === model_id)
    : undefined;
  const thinking_entry = own_entry ?? select_thinking_entry(matches, protocol);
  const protocol_entry = resolve_protocol_catalog_entry(own_entry, matches, protocol);
  let compat = protocol_entry?.compat;
  const max_request_bytes = protocol_entry?.inputLimits?.maxRequestBytes;
  // 两项容量可能来自不同供应商，分别取最大值。没有规格时保留自动容量回退。
  let context_window: number | null = cached?.window ?? null;
  let max_tokens: number | null = null;
  for (const entry of matches) {
    if (entry.contextWindow > (context_window ?? 0)) context_window = entry.contextWindow;
    if (entry.maxTokens > (max_tokens ?? 0)) max_tokens = entry.maxTokens;
  }
  let reasoning = is_acp || (thinking_entry?.reasoning ?? false);
  let acp_levels = is_acp
    ? (cached?.levels ?? (["DEFAULT", "LOW", "MEDIUM", "HIGH", "XHIGH"] as const))
    : undefined;
  let thinking_level_map = thinking_entry?.thinkingLevelMap;
  let request: ModelRequestPolicy | undefined;
  const match_id = model_id.toLowerCase();
  const match_provider = model.provider.toLowerCase();
  const match_host = URL.parse(endpoint.base_url)?.hostname.toLowerCase() ?? "";
  for (const override of overrides) {
    const { match } = override;
    if (
      (match.provider && match.provider.trim().toLowerCase() !== match_provider) ||
      (match.protocol && match.protocol !== protocol) ||
      (match.host && match.host.trim().toLowerCase() !== match_host) ||
      (match.model !== undefined && !match_model_patterns(match.model, match_id))
    )
      continue;
    // 覆写显式声明思考档位表或关闭思考时，撤销 ACP 默认档位列表改走统一计算。
    if (override.thinking_level_map || override.reasoning === false) acp_levels = undefined;
    reasoning = override.reasoning ?? reasoning;
    context_window = override.context_window ?? context_window;
    max_tokens = override.max_tokens ?? max_tokens;
    if (override.thinking_level_map)
      thinking_level_map = { ...thinking_level_map, ...override.thinking_level_map };
    // 指定协议的规则已在加载时校验，跨协议规则要等实际传输协议确定。
    if (override.compat && (match.protocol || valid_compat(protocol, override.compat, true)))
      compat = { ...compat, ...override.compat };
    if (override.request) {
      request = {
        ...request,
        ...override.request,
        ...(request?.default_body || override.request.default_body
          ? { default_body: { ...request?.default_body, ...override.request.default_body } }
          : {}),
      };
    }
  }
  // ACP 容量由应用托管，在 Pi Durable 对端静默压缩前为可写入 `.lg` 的摘要留出余量。
  const automatic_agent_limits = resolve_automatic_agent_limits(
    is_acp
      ? Math.min(context_window ?? ACP_MANAGED_CONTEXT_WINDOW, ACP_MANAGED_CONTEXT_WINDOW)
      : context_window,
    max_tokens ?? (is_acp ? LARGE_AUTOMATIC_OUTPUT_LIMIT : null),
  );
  const agent = resolve_agent_limits(
    is_acp ? DEFAULT_MODEL_AGENT_CONFIG : agent_config,
    automatic_agent_limits,
  );
  return {
    agent_config: agent.config,
    agent_limits: agent.limits,
    available_thinking_levels:
      acp_levels ??
      resolve_available_thinking_levels(
        {
          id: model_id,
          provider: model.provider,
          api: protocol,
          reasoning,
          contextWindow: agent.limits.context_window,
          maxTokens: agent.limits.max_output_tokens,
          ...(thinking_level_map && { thinkingLevelMap: thinking_level_map }),
        },
        endpoint.base_url,
      ),
    context_window,
    max_tokens,
    reasoning,
    ...(thinking_level_map && { thinking_level_map }),
    ...(compat && { compat }),
    ...(max_request_bytes === undefined ? {} : { max_request_bytes }),
    ...(request && { request }),
  };
}

/** 匹配单条或多条星号通配符模型名规则（大小写不敏感）。 */
function match_model_patterns(pattern: string | readonly string[], value: string): boolean {
  return typeof pattern === "string"
    ? match_wildcard(pattern.trim().toLowerCase(), value)
    : pattern.some((item) => match_wildcard(item.trim().toLowerCase(), value));
}

/** 只解释星号；前后缀锚定，中间片段按声明顺序查找。 */
function match_wildcard(pattern: string, value: string): boolean {
  const parts = pattern.split("*");
  const prefix = parts[0]!;
  if (parts.length === 1) return value === prefix;
  const suffix = parts[parts.length - 1]!;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (let index = 1; index < parts.length - 1; index++) {
    const part = parts[index]!;
    const found = value.indexOf(part, offset);
    if (found < 0) return false;
    offset = found + part.length;
  }
  return offset <= value.length - suffix.length;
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

/** 网关方言只认本供应商。缺少自有记录时，原生协议沿用原厂的工具、思考和请求限制。 */
function resolve_protocol_catalog_entry(
  own: PiCatalogModel | undefined,
  matches: readonly PiCatalogModel[],
  protocol: ModelProtocol,
): PiCatalogModel | undefined {
  if (own) {
    const azure = own.api === "azure-openai-responses" && protocol === "openai-responses";
    return own.api === protocol || azure ? own : undefined;
  }
  if (protocol === "google-generative-ai" || protocol === "google-vertex")
    return matches.find(
      (item) => item.provider === "google" && item.api === "google-generative-ai",
    );
  if (protocol === "anthropic-messages")
    return matches.find((item) => item.provider === "anthropic" && item.api === protocol);
  return undefined;
}

/** 跨供应商思考消歧：原厂优先；同级先比显式档位表与产品档位数，再按同协议和供应商名收口。 */
function select_thinking_entry(
  matches: readonly PiCatalogModel[],
  protocol: ModelProtocol,
): PiCatalogModel | undefined {
  if (matches.length <= 1) return matches[0];
  const first_party = matches.filter((item) => is_first_party_pi_provider(item.provider));
  const candidates = first_party.length > 0 ? first_party : matches;
  if (candidates.length === 1) return candidates[0];
  let best = candidates[0]!;
  let best_levels = count_product_thinking_levels(best);
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const candidate_levels = count_product_thinking_levels(candidate);
    if (is_better_thinking_entry(candidate, candidate_levels, best, best_levels, protocol)) {
      best = candidate;
      best_levels = candidate_levels;
    }
  }
  return best;
}

/** 比较同级思考候选，显式声明档位表优先于未配置，避免缺省回退压过明确裁剪。 */
function is_better_thinking_entry(
  candidate: PiCatalogModel,
  candidate_levels: number,
  current: PiCatalogModel,
  current_levels: number,
  protocol: ModelProtocol,
): boolean {
  if (candidate.reasoning !== current.reasoning) return candidate.reasoning;
  const candidate_explicit = candidate.reasoning && candidate.thinkingLevelMap !== undefined;
  const current_explicit = current.reasoning && current.thinkingLevelMap !== undefined;
  if (candidate_explicit !== current_explicit) return candidate_explicit;
  if (candidate_levels !== current_levels) return candidate_levels > current_levels;
  const candidate_same_api = candidate.api === protocol;
  const current_same_api = current.api === protocol;
  if (candidate_same_api !== current_same_api) return candidate_same_api;
  return candidate.provider < current.provider;
}

/** 仅统计产品实际暴露的显式思考档位数，排除不暴露的 `minimal`。 */
function count_product_thinking_levels(entry: PiCatalogModel): number {
  if (!entry.reasoning) return 0;
  return resolve_available_thinking_levels(entry, "").length - 1;
}

/** Pi 决定显式档位；产品另提供沿用供应商默认的选项。 */
function resolve_available_thinking_levels(
  entry: PiCatalogModel,
  base_url: string,
): readonly ModelThinkingLevel[] {
  if (!entry.reasoning) return ["DEFAULT"];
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

/** 合并用户显式 Agent 容量与自动容量，并确保压缩预留始终可用。 */
function resolve_agent_limits(
  value: JsonValue | undefined,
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
