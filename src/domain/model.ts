import { DEFAULT_SEARCH_PROVIDER_ID, is_search_provider_id, type SearchProviderId } from "./search";
import { resolve_app_locale } from "./app-language";
import {
  is_json_record,
  read_json_integer,
  read_json_number,
  read_json_record,
  type JsonRecord,
} from "./json";
import { normalize_model_agent_config, type ModelAgentConfig } from "./model-agent";

import {
  NO_MODEL_REQUIRED,
  get_provider_display_name,
  read_model_connection,
  resolve_model_auth_mode,
  supports_provider_protocol,
  type ModelAuthMode,
  type ModelProtocol,
  type ModelProviderId,
  type ProviderRule,
} from "./model-provider";
export * from "./model-provider";

export const MODEL_THINKING_LEVELS = [
  "DEFAULT",
  "OFF",
  "LOW",
  "MEDIUM",
  "HIGH",
  "XHIGH",
  "MAX",
] as const; // 保持默认适用于所有模型；其余等级由模型能力决定

/** 速度选项固定展示，DEFAULT 表示交由供应商选择服务档位。 */
export const MODEL_SPEED_LEVELS = ["STANDARD", "FAST", "ULTRAFAST", "DEFAULT"] as const;
export type ModelSpeedLevel = (typeof MODEL_SPEED_LEVELS)[number];

/** 收窄配置与界面输入，供请求快照共用。 */
export function is_model_speed_level(value: unknown): value is ModelSpeedLevel {
  return MODEL_SPEED_LEVELS.some((level) => level === value);
}

/** 仅 OpenAI Responses 协议支持服务速度档位。 */
export function supports_model_speed_level(protocol: ModelProtocol): boolean {
  return protocol === "openai-responses";
}

/** 使用当前协议归一化速度，避免切回 Responses 时恢复旧的付费档位。 */
export function normalize_model_speed_level(
  protocol: ModelProtocol,
  value: unknown,
): ModelSpeedLevel {
  return supports_model_speed_level(protocol) && is_model_speed_level(value) ? value : "DEFAULT";
}

/** 可跟随用途以 null 表示跟随，失效选择也恢复为 null。 */
export const AGENT_FUNCTION_USAGES = ["agent_batch_translation", "agent_media"] as const;
export type AgentFunctionUsage = (typeof AGENT_FUNCTION_USAGES)[number];
/** LLM 解析和旧模型 ID 迁移只处理这些用途。 */
export const LLM_SELECTION_TARGETS = ["agent", ...AGENT_FUNCTION_USAGES] as const;
export type LlmSelectionTarget = (typeof LLM_SELECTION_TARGETS)[number];
export const MODEL_SELECTION_TARGETS = [...LLM_SELECTION_TARGETS, "agent_search"] as const;
export type ModelSelectionTarget = (typeof MODEL_SELECTION_TARGETS)[number];
/** 批量工具只允许按这些用途解析用户配置。 */
export const AGENT_MODEL_USAGES = ["agent", "batch_translation", "media"] as const;
export type AgentModelUsage = (typeof AGENT_MODEL_USAGES)[number];

/** LLM 功能用途可跟随主控；搜索用途始终指向独立供应商。 */
export type ModelSelection = {
  agent: string;
  agent_search: SearchProviderId;
  agent_media: string | null;
  agent_batch_translation: string | null;
};
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number];
export type EffectiveModelRequest = Readonly<{
  model_id: string;
  thinking_level: ModelThinkingLevel | "CUSTOM";
}>;

/** 持久化在单模型上的请求参数（不含归属供应商的自定义请求头）。 */
export type ProviderModelRequestConfig = {
  speed_level: ModelSpeedLevel; // Responses 请求服务档位，与思考等级独立。
  extra_body: JsonRecord; // 请求层额外 body
  extra_body_custom_enable: boolean; // 是否启用自定义 body
};

/** 执行态扁平快照上的完整请求参数（合并供应商请求头与模型请求体）。 */
export type ModelRequestConfig = ProviderModelRequestConfig & {
  extra_headers: JsonRecord; // 请求层额外 headers
  extra_headers_custom_enable: boolean; // 是否启用自定义 headers
};

export type ModelThresholdConfig = {
  input_token_limit: number; // 输入 token 限制
  output_token_limit: number; // 输出 token 限制
  rpm_limit: number; // 每分钟请求数限制，0 表示按并发额度控制默认发起节奏。
  concurrency_limit: number; // 并发限制；0 时由批量请求调度器决定。
};

export type ModelThinkingConfig = {
  level: ModelThinkingLevel; // 思考等级
};

export type ModelGenerationConfig = {
  temperature: number; // 温度
  temperature_custom_enable: boolean; // 是否启用自定义温度
  top_p: number; // Top P
  top_p_custom_enable: boolean; // 是否启用自定义 Top P
};

/** 供应商下单个模型的持久化配置（不含连接字段，不含冗余 name）。 */
export type ProviderModelConfig = {
  id: string; // UUID，供 model_selection 稳定引用
  model_id: string; // 远端模型标识，同供应商内唯一，非空
  agent: ModelAgentConfig;
  request: ProviderModelRequestConfig;
  threshold: ModelThresholdConfig;
  thinking: ModelThinkingConfig;
  generation: ModelGenerationConfig;
};

/** 单个供应商的持久化配置（1 URL + 1 Key + 1 协议 + 可选请求头 + 1..N 个模型）。 */
export type ProviderConfig = {
  id: string; // llm_preset 固定为模板 provider_id；llm_user 为 UUID
  provider: ModelProviderId; // 指向内置供应商模板 provider_id
  name: string; // 供应商显示名称（llm_preset 跟随当前语言只读）
  protocol: ModelProtocol;
  api_url: string;
  api_key: string;
  extra_headers: JsonRecord;
  extra_headers_custom_enable: boolean;
  models: ProviderModelConfig[]; // 不变量：length >= 1，且 model_id 唯一
};

/**
 * 一次执行所消费的扁平不可变模型快照（合并供应商连接 + 模型参数 + 模板认证模式）。
 * 供 LLMClient、Agent、BatchTranslation、BatchRequest、ModelTest、CLI 统一消费。
 */
export type ModelConfig = {
  id: string; // 模型配置 UUID（ProviderModelConfig.id）
  provider_id: string; // 所属供应商实例 ID（ProviderConfig.id）
  provider: ModelProviderId; // 内置模板 ID
  auth: ModelAuthMode;
  provider_name: string; // 供应商显示名（日志/展示区分来源）
  name: string; // 展示标识：即 model_id（兼容批任务详情等已有日志消费方）
  protocol: ModelProtocol;
  api_url: string;
  api_key: string;
  model_id: string;
  agent: ModelAgentConfig;
  request: ModelRequestConfig;
  threshold: ModelThresholdConfig;
  thinking: ModelThinkingConfig;
  generation: ModelGenerationConfig;
};

const MODEL_THINKING_LEVEL_SET = new Set<ModelThinkingLevel>(MODEL_THINKING_LEVELS);

/** 模型解析、设置界面和任务规划共用的阈值默认值。 */
export const DEFAULT_MODEL_THRESHOLD_CONFIG: Readonly<ModelThresholdConfig> = Object.freeze({
  input_token_limit: 768,
  output_token_limit: 4096,
  rpm_limit: 0,
  concurrency_limit: 0,
});

const DEFAULT_GENERATION_CONFIG = {
  temperature: 0.95,
  top_p: 0.95,
} as const;

/** 基于供应商模板构造单条模型配置，供新建供应商、重置预设与追加模型共用。 */
export function create_provider_model_entry(
  rule: ProviderRule,
  id: string,
  model_id?: string,
  overrides?: JsonRecord,
  protocol: ModelProtocol = rule.protocol,
): ProviderModelConfig {
  const effective_model_id = (model_id ?? rule.model_id).trim() || NO_MODEL_REQUIRED;
  return normalize_provider_model_config(
    {
      model_id: effective_model_id,
      thinking: rule.thinking,
      threshold: rule.threshold,
      ...overrides,
      id,
    },
    protocol,
    id,
  );
}

/** 基于供应商模板构造完整的两层供应商配置（自带 1 条模板默认模型）。 */
export function create_provider_config(
  rule: ProviderRule,
  provider_id: string,
  model_entry_id: string,
  app_language: unknown,
  overrides?: JsonRecord,
): ProviderConfig {
  const protocol =
    overrides !== undefined && supports_provider_protocol(rule, overrides["protocol"])
      ? overrides["protocol"]
      : rule.protocol;
  const auth = rule.auth;
  const raw_name = typeof overrides?.["name"] === "string" ? overrides["name"].trim() : "";
  const default_name = get_provider_display_name(rule, resolve_app_locale(app_language));
  const raw_api_url =
    overrides !== undefined && Object.hasOwn(overrides, "api_url")
      ? String(overrides["api_url"] ?? "")
      : (rule.urls[protocol] ?? "");
  const raw_api_key =
    overrides !== undefined && Object.hasOwn(overrides, "api_key")
      ? String(overrides["api_key"] ?? "").trim() || rule.api_key
      : rule.api_key;
  const extra_headers = structuredClone(read_json_record(overrides?.["extra_headers"]));
  const extra_headers_custom_enable =
    auth !== "antigravity_acp" && Boolean(overrides?.["extra_headers_custom_enable"]);
  const model_overrides =
    overrides && is_json_record(overrides["model"]) ? overrides["model"] : undefined;
  return {
    id: provider_id,
    provider: rule.provider_id,
    name: rule.group === "llm_preset" ? default_name : raw_name || default_name,
    protocol,
    api_url: auth === "api_key" ? raw_api_url : "",
    api_key: auth === "api_key" ? raw_api_key : "",
    extra_headers: auth !== "antigravity_acp" ? extra_headers : {},
    extra_headers_custom_enable,
    models: [
      create_provider_model_entry(rule, model_entry_id, undefined, model_overrides, protocol),
    ],
  };
}

/** 归一化持久化单模型记录，保证 `model_id` 非空并隔离嵌套对象引用。 */
export function normalize_provider_model_config(
  payload: unknown,
  protocol: ModelProtocol,
  fallback_id: string,
  fallback_model_id: string = NO_MODEL_REQUIRED,
): ProviderModelConfig {
  const record = read_json_record(payload);
  const raw_id = typeof record["id"] === "string" ? record["id"].trim() : "";
  const raw_model_id = typeof record["model_id"] === "string" ? record["model_id"].trim() : "";
  return {
    id: raw_id || fallback_id,
    model_id: raw_model_id || fallback_model_id.trim() || NO_MODEL_REQUIRED,
    agent: normalize_model_agent_config(record["agent"]).config,
    request: normalize_provider_model_request_config(protocol, record["request"]),
    threshold: normalize_threshold_config(record["threshold"]),
    thinking: {
      level: normalize_model_thinking_level(read_json_record(record["thinking"])["level"]),
    },
    generation: normalize_generation_config(record["generation"]),
  };
}

/** 归一化持久化供应商记录，维护「至少 1 个模型 + 同供应商内 `model_id` 唯一」不变量。 */
export function normalize_provider_config(
  payload: unknown,
  fallback_id: string,
  rule: ProviderRule,
  new_model_id: () => string,
  app_language?: unknown,
): ProviderConfig {
  const record = read_json_record(payload);
  const connection = read_model_connection(record, rule);
  const raw_id = typeof record["id"] === "string" ? record["id"].trim() : "";
  const id = rule.group === "llm_preset" ? rule.provider_id : raw_id || fallback_id;
  const raw_name = typeof record["name"] === "string" ? record["name"].trim() : "";
  const default_name = get_provider_display_name(rule, resolve_app_locale(app_language));
  const raw_models = Array.isArray(record["models"]) ? record["models"].filter(is_json_record) : [];
  const seen_model_ids = new Set<string>();
  const models: ProviderModelConfig[] = [];
  for (const item of raw_models) {
    const normalized = normalize_provider_model_config(
      item,
      connection.protocol,
      new_model_id(),
      rule.model_id || NO_MODEL_REQUIRED,
    );
    if (seen_model_ids.has(normalized.model_id)) continue;
    seen_model_ids.add(normalized.model_id);
    models.push(normalized);
  }
  if (models.length === 0) {
    models.push(
      create_provider_model_entry(rule, new_model_id(), undefined, undefined, connection.protocol),
    );
  }
  return {
    id,
    provider: rule.provider_id,
    name: rule.group === "llm_preset" ? default_name : raw_name || default_name,
    protocol: connection.protocol,
    api_url: connection.api_url,
    api_key: connection.api_key,
    extra_headers:
      rule.auth !== "antigravity_acp"
        ? structuredClone(read_json_record(record["extra_headers"]))
        : {},
    extra_headers_custom_enable:
      rule.auth !== "antigravity_acp" && Boolean(record["extra_headers_custom_enable"]),
    models,
  };
}

/** 唯一配置树 → 执行快照合成入口，隔离持久化结构与运行态消费。 */
export function build_runtime_model_config(
  provider: Readonly<Omit<ProviderConfig, "models">>,
  model: Readonly<ProviderModelConfig>,
  rule: ProviderRule,
): ModelConfig {
  const auth = rule.auth;
  return {
    id: model.id,
    provider_id: provider.id,
    provider: rule.provider_id,
    auth,
    provider_name: provider.name,
    name: model.model_id,
    protocol: provider.protocol,
    api_url: auth === "api_key" ? provider.api_url : "",
    api_key: auth === "api_key" ? provider.api_key : "",
    model_id: model.model_id,
    agent: { ...model.agent },
    request: {
      speed_level: normalize_model_speed_level(provider.protocol, model.request.speed_level),
      extra_headers: auth !== "antigravity_acp" ? structuredClone(provider.extra_headers) : {},
      extra_headers_custom_enable:
        auth !== "antigravity_acp" && provider.extra_headers_custom_enable,
      extra_body: auth !== "antigravity_acp" ? structuredClone(model.request.extra_body) : {},
      extra_body_custom_enable:
        auth !== "antigravity_acp" && model.request.extra_body_custom_enable,
    },
    threshold: { ...model.threshold },
    thinking: { level: model.thinking.level },
    generation: { ...model.generation },
  };
}

/** 从扁平记录生成一次执行所需的独立模型快照（供执行边界与旧配置迁移使用）。 */
export function normalize_model_config(
  payload: unknown,
  fallback_id: string,
  rule?: ProviderRule,
): ModelConfig {
  const record = read_json_record(payload);
  const connection = read_model_connection(record, rule);
  const id = String(record["id"] ?? fallback_id);
  const provider_id = String(
    record["provider_id"] ?? (rule?.group === "llm_preset" ? rule.provider_id : id),
  );
  const raw_name = String(record["name"] ?? "");
  const provider_name = String(record["provider_name"] ?? raw_name);
  return {
    id,
    provider_id,
    ...connection,
    auth:
      rule?.auth ??
      resolve_model_auth_mode({ auth: record["auth"], provider: connection.provider }),
    provider_name,
    name: raw_name || connection.model_id,
    agent: normalize_model_agent_config(record["agent"]).config,
    request: normalize_request_config(connection.protocol, record["request"]),
    threshold: normalize_threshold_config(record["threshold"]),
    thinking: {
      level: normalize_model_thinking_level(read_json_record(record["thinking"])["level"]),
    },
    generation: normalize_generation_config(record["generation"]),
  };
}

/** 旧配置缺少有效思考等级时沿用关闭推理的行为。 */
export function normalize_model_thinking_level(value: unknown): ModelThinkingLevel {
  return is_model_thinking_level(value) ? value : "OFF";
}

/** 补齐单模型请求配置并复制扩展对象，隔离调用方的嵌套引用。 */
function normalize_provider_model_request_config(
  protocol: ModelProtocol,
  value: unknown,
): ProviderModelRequestConfig {
  const record = read_json_record(value);
  return {
    speed_level: normalize_model_speed_level(protocol, record["speed_level"]),
    extra_body: structuredClone(read_json_record(record["extra_body"])),
    extra_body_custom_enable: Boolean(record["extra_body_custom_enable"]),
  };
}

/** 补齐执行态完整请求配置并复制扩展对象，隔离调用方的嵌套引用。 */
function normalize_request_config(protocol: ModelProtocol, value: unknown): ModelRequestConfig {
  const record = read_json_record(value);
  return {
    ...normalize_provider_model_request_config(protocol, record),
    extra_headers: structuredClone(read_json_record(record["extra_headers"])),
    extra_headers_custom_enable: Boolean(record["extra_headers_custom_enable"]),
  };
}

/** 将请求阈值收敛为有限数值，缺失项采用领域默认值。 */
function normalize_threshold_config(value: unknown): ModelThresholdConfig {
  const record = read_json_record(value);
  return {
    input_token_limit: read_json_number(
      record["input_token_limit"],
      DEFAULT_MODEL_THRESHOLD_CONFIG.input_token_limit,
    ),
    output_token_limit: read_json_number(
      record["output_token_limit"],
      DEFAULT_MODEL_THRESHOLD_CONFIG.output_token_limit,
    ),
    rpm_limit: read_json_number(record["rpm_limit"], DEFAULT_MODEL_THRESHOLD_CONFIG.rpm_limit),
    concurrency_limit: Math.max(
      0,
      read_json_integer(
        record["concurrency_limit"],
        DEFAULT_MODEL_THRESHOLD_CONFIG.concurrency_limit,
      ),
    ),
  };
}

/** 分别归一生成参数及其启用标志。 */
function normalize_generation_config(value: unknown): ModelGenerationConfig {
  const record = read_json_record(value);
  return {
    temperature: read_json_number(record["temperature"], DEFAULT_GENERATION_CONFIG.temperature),
    temperature_custom_enable: Boolean(record["temperature_custom_enable"]),
    top_p: read_json_number(record["top_p"], DEFAULT_GENERATION_CONFIG.top_p),
    top_p_custom_enable: Boolean(record["top_p_custom_enable"]),
  };
}

/** 配置、API 与执行解析共用同一模型用途形状，未知键不会进入运行时。 */
export function normalize_model_selection(value: unknown): ModelSelection {
  const record = read_json_record(value);
  // 设置读取先于模型条目迁移，须在这里接住旧工作台的翻译模型 ID。
  const legacy_translation = read_model_selection_id(record["translation"]) || null;
  const agent = read_model_selection_id(record["agent"]) || legacy_translation || "";
  return {
    agent,
    agent_batch_translation:
      read_model_selection_id(record["agent_batch_translation"]) ||
      (legacy_translation === agent ? null : legacy_translation),
    agent_search: is_search_provider_id(record["agent_search"])
      ? record["agent_search"]
      : DEFAULT_SEARCH_PROVIDER_ID,
    agent_media: read_model_selection_id(record["agent_media"]) || null,
  };
}

/** 校验共享思考等级，具体模型支持范围由能力解析决定。 */
export function is_model_thinking_level(value: unknown): value is ModelThinkingLevel {
  return MODEL_THINKING_LEVEL_SET.has(value as ModelThinkingLevel);
}

/** 模型选择只接受裁剪后的字符串，空值交由用途规则处理。 */
function read_model_selection_id(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
