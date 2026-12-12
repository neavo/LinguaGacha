import { is_search_provider_id, type SearchProviderId } from "./search";
import { resolve_app_locale } from "./app-language";
import {
  is_json_record,
  read_json_integer,
  read_json_number,
  read_json_record,
  read_json_string,
  type JsonRecord,
} from "./json";
import { normalize_model_agent_config, type ModelAgentConfig } from "./model-agent";

import {
  MODEL_AUTH_CAPABILITIES,
  NO_MODEL_REQUIRED,
  get_provider_display_name,
  read_model_connection,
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

export const MODEL_SPEED_LEVELS = ["STANDARD", "FAST", "ULTRAFAST", "DEFAULT"] as const; // 速度选项固定展示，DEFAULT 表示交由供应商选择服务档位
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

export const AGENT_FUNCTION_USAGES = ["agent_batch_translation", "agent_media"] as const; // 可跟随用途以 null 表示跟随，失效选择也恢复为 null
export type AgentFunctionUsage = (typeof AGENT_FUNCTION_USAGES)[number];
export const LLM_SELECTION_TARGETS = ["agent", ...AGENT_FUNCTION_USAGES] as const; // LLM 解析和旧模型 ID 迁移只处理这些用途
export type LlmSelectionTarget = (typeof LLM_SELECTION_TARGETS)[number];
export const MODEL_SELECTION_TARGETS = [...LLM_SELECTION_TARGETS, "agent_search"] as const; // 顶部用途槽全部目标
export type ModelSelectionTarget = (typeof MODEL_SELECTION_TARGETS)[number];
export const AGENT_MODEL_USAGES = ["agent", "batch_translation", "media"] as const; // 批量工具允许解析的用户配置用途
export type AgentModelUsage = (typeof AGENT_MODEL_USAGES)[number];

/** LLM 功能用途可跟随主控；搜索用途指向独立搜索供应商，null 表示未设置。 */
export type ModelSelection = {
  agent: string;
  agent_search: SearchProviderId | null;
  agent_media: string | null;
  agent_batch_translation: string | null;
};
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number];
export type EffectiveModelRequest = Readonly<{
  model_id: string;
  thinking_level: ModelThinkingLevel | "CUSTOM";
}>;

/** 单模型持久化与执行态共用的请求扩展参数。 */
export type ModelRequestConfig = {
  speed_level: ModelSpeedLevel; // Responses 请求服务档位，与思考等级独立。
  extra_headers: JsonRecord; // 请求层额外 headers
  extra_headers_custom_enable: boolean; // 是否启用自定义 headers
  extra_body: JsonRecord; // 请求层额外 body
  extra_body_custom_enable: boolean; // 是否启用自定义 body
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
  request: ModelRequestConfig;
  threshold: ModelThresholdConfig;
  thinking: ModelThinkingConfig;
  generation: ModelGenerationConfig;
};

/** 单个供应商的持久化配置（1 URL + 1 Key + 1 协议 + 1..N 个模型）。 */
export type ProviderConfig = {
  id: string; // llm_preset 固定为模板 provider_id；llm_user 为 UUID
  provider: ModelProviderId; // 指向内置供应商模板 provider_id
  name: string; // 供应商显示名称（llm_preset 跟随当前语言只读）
  protocol: ModelProtocol; // 供应商统一传输协议
  api_url: string; // 供应商请求根地址（仅 `key` 模式有效）
  api_key: string; // 供应商接口密钥（仅 `key` 模式有效）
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
  auth: ModelAuthMode; // 供应商认证模式
  provider_name: string; // 供应商显示名（日志/展示区分来源）
  name: string; // 展示标识：即 model_id（兼容批任务详情等已有日志消费方）
  protocol: ModelProtocol; // 传输协议
  api_url: string; // 请求根地址
  api_key: string; // 接口密钥
  model_id: string; // 远端模型标识
  agent: ModelAgentConfig; // Agent 上下文与输出容量
  request: ModelRequestConfig; // 请求速度与扩展头/体
  threshold: ModelThresholdConfig; // 限流与切块阈值
  thinking: ModelThinkingConfig; // 思考等级
  generation: ModelGenerationConfig; // 采样参数
};

const MODEL_THINKING_LEVEL_SET = new Set<ModelThinkingLevel>(MODEL_THINKING_LEVELS); // 思考等级快速成员校验集合

/** 模型解析、设置界面和任务规划共用的阈值默认值。 */
export const DEFAULT_MODEL_THRESHOLD_CONFIG: Readonly<ModelThresholdConfig> = Object.freeze({
  input_token_limit: 768,
  output_token_limit: 0,
  rpm_limit: 0,
  concurrency_limit: 0,
});

// 未启用自定义采样时的默认参数基线。
const DEFAULT_GENERATION_CONFIG = {
  temperature: 0.95,
  top_p: 0.95,
} as const;

/** 基于供应商模板构造单条模型配置，供新建供应商、重置预设与追加模型共用。 */
export function create_provider_model_entry(
  rule: ProviderRule,
  id: string,
  model_id?: string,
  protocol: ModelProtocol = rule.protocol,
): ProviderModelConfig {
  const effective_model_id = (model_id ?? rule.model_id).trim() || NO_MODEL_REQUIRED;
  return normalize_provider_model_config(
    {
      id,
      model_id: effective_model_id,
      thinking: rule.thinking,
      threshold: rule.threshold,
    },
    protocol,
    id,
    NO_MODEL_REQUIRED,
    rule.auth,
  );
}

/** 基于供应商模板构造完整的两层供应商配置（自带 1 条模板默认模型）。 */
export function create_provider_config(
  rule: ProviderRule,
  provider_id: string,
  model_entry_id: string,
  app_language: unknown,
): ProviderConfig {
  const protocol = rule.protocol;
  return {
    id: provider_id,
    provider: rule.provider_id,
    name: get_provider_display_name(rule, resolve_app_locale(app_language)),
    protocol,
    api_url: rule.urls[protocol] ?? "",
    api_key: rule.api_key,
    models: [create_provider_model_entry(rule, model_entry_id, undefined, protocol)],
  };
}

/** 归一化供应商连接与显示元数据；`llm_preset` 强制固定模板 ID 与本地化名称。 */
export function normalize_provider_meta(
  record: JsonRecord,
  rule: ProviderRule,
  new_id: () => string,
  app_language?: unknown,
): Omit<ProviderConfig, "models"> {
  const connection = read_model_connection(record, rule);
  const raw_id = typeof record["id"] === "string" ? record["id"].trim() : "";
  const raw_name = typeof record["name"] === "string" ? record["name"].trim() : "";
  const default_name = get_provider_display_name(rule, resolve_app_locale(app_language));
  return {
    id: rule.group === "llm_preset" ? rule.provider_id : raw_id || new_id(),
    provider: rule.provider_id,
    name: rule.group === "llm_preset" ? default_name : raw_name || default_name,
    protocol: connection.protocol,
    api_url: connection.api_url,
    api_key: connection.api_key,
  };
}

/** 归一化持久化单模型记录，保证 `model_id` 非空并隔离嵌套对象引用。 */
export function normalize_provider_model_config(
  payload: unknown,
  protocol: ModelProtocol,
  fallback_id: string,
  fallback_model_id: string = NO_MODEL_REQUIRED,
  auth: ModelAuthMode = protocol === "antigravity-acp" ? "agyacp" : "key",
): ProviderModelConfig {
  const record = read_json_record(payload);
  const raw_id = typeof record["id"] === "string" ? record["id"].trim() : "";
  const raw_model_id = typeof record["model_id"] === "string" ? record["model_id"].trim() : "";
  return {
    id: raw_id || fallback_id,
    model_id: raw_model_id || fallback_model_id.trim() || NO_MODEL_REQUIRED,
    agent: normalize_model_agent_config(record["agent"]).config,
    request: normalize_request_config(protocol, auth, record["request"]),
    threshold: normalize_threshold_config(auth, record["threshold"]),
    thinking: {
      level: normalize_model_thinking_level(read_json_record(record["thinking"])["level"]),
    },
    generation: normalize_generation_config(auth, record["generation"]),
  };
}

/** 归一化持久化供应商记录，维护「至少 1 个模型 + 同供应商内 `model_id` 唯一」不变量。 */
export function normalize_provider_config(
  payload: unknown,
  rule: ProviderRule,
  new_id: () => string,
  app_language?: unknown,
): ProviderConfig {
  const record = read_json_record(payload);
  const meta = normalize_provider_meta(record, rule, new_id, app_language);
  const raw_models = Array.isArray(record["models"]) ? record["models"].filter(is_json_record) : [];
  const seen_model_ids = new Set<string>();
  const models: ProviderModelConfig[] = [];
  for (const item of raw_models) {
    const normalized = normalize_provider_model_config(
      item,
      meta.protocol,
      new_id(),
      rule.model_id || NO_MODEL_REQUIRED,
      rule.auth,
    );
    if (seen_model_ids.has(normalized.model_id)) continue;
    seen_model_ids.add(normalized.model_id);
    models.push(normalized);
  }
  if (models.length === 0) {
    models.push(create_provider_model_entry(rule, new_id(), undefined, meta.protocol));
  }
  return { ...meta, models };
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
    api_url: provider.api_url,
    api_key: provider.api_key,
    model_id: model.model_id,
    agent: { ...model.agent },
    request: normalize_request_config(provider.protocol, auth, model.request),
    threshold: normalize_threshold_config(auth, model.threshold),
    thinking: { level: model.thinking.level },
    generation: normalize_generation_config(auth, model.generation),
  };
}

/** 供旧版扁平配置迁移与测试夹具构造扁平模型快照使用。 */
export function normalize_model_config(
  payload: unknown,
  fallback_id: string,
  rule?: ProviderRule,
): ModelConfig {
  const record = read_json_record(payload);
  const connection = read_model_connection(record, rule);
  const id = read_json_string(record["id"], fallback_id);
  const provider_id = read_json_string(
    record["provider_id"],
    rule?.group === "llm_preset" ? rule.provider_id : id,
  );
  const raw_name = read_json_string(record["name"]);
  const provider_name = read_json_string(record["provider_name"], raw_name);
  return {
    id,
    provider_id,
    ...connection,
    provider_name,
    name: raw_name || connection.model_id,
    agent: normalize_model_agent_config(record["agent"]).config,
    request: normalize_request_config(connection.protocol, connection.auth, record["request"]),
    threshold: normalize_threshold_config(connection.auth, record["threshold"]),
    thinking: {
      level: normalize_model_thinking_level(read_json_record(record["thinking"])["level"]),
    },
    generation: normalize_generation_config(connection.auth, record["generation"]),
  };
}

/** 旧配置缺少有效思考等级时沿用关闭推理的行为。 */
export function normalize_model_thinking_level(value: unknown): ModelThinkingLevel {
  return is_model_thinking_level(value) ? value : "OFF";
}

/** 补齐请求扩展配置并复制嵌套对象；不支持自定义头/体的模式统一清零。 */
function normalize_request_config(
  protocol: ModelProtocol,
  auth: ModelAuthMode,
  value: unknown,
): ModelRequestConfig {
  const record = read_json_record(value);
  const capabilities = MODEL_AUTH_CAPABILITIES[auth];
  return {
    speed_level: normalize_model_speed_level(protocol, record["speed_level"]),
    extra_headers: capabilities.request_extras
      ? structuredClone(read_json_record(record["extra_headers"]))
      : {},
    extra_headers_custom_enable:
      capabilities.request_extras && Boolean(record["extra_headers_custom_enable"]),
    extra_body: capabilities.request_extras
      ? structuredClone(read_json_record(record["extra_body"]))
      : {},
    extra_body_custom_enable:
      capabilities.request_extras && Boolean(record["extra_body_custom_enable"]),
  };
}

/** 将请求阈值收敛为有限数值；受管并发与非 `key` 输出上限统一归零。 */
function normalize_threshold_config(auth: ModelAuthMode, value: unknown): ModelThresholdConfig {
  const record = read_json_record(value);
  const capabilities = MODEL_AUTH_CAPABILITIES[auth];
  return {
    input_token_limit: read_json_number(
      record["input_token_limit"],
      DEFAULT_MODEL_THRESHOLD_CONFIG.input_token_limit,
    ),
    output_token_limit: capabilities.output_token_limit
      ? read_json_number(
          record["output_token_limit"],
          DEFAULT_MODEL_THRESHOLD_CONFIG.output_token_limit,
        )
      : 0,
    rpm_limit: capabilities.concurrency
      ? read_json_number(record["rpm_limit"], DEFAULT_MODEL_THRESHOLD_CONFIG.rpm_limit)
      : 0,
    concurrency_limit: capabilities.concurrency
      ? Math.max(
          0,
          read_json_integer(
            record["concurrency_limit"],
            DEFAULT_MODEL_THRESHOLD_CONFIG.concurrency_limit,
          ),
        )
      : 0,
  };
}

/** 分别归一生成参数及其启用标志；非 `key` 模式强制关闭采样覆写开关。 */
function normalize_generation_config(auth: ModelAuthMode, value: unknown): ModelGenerationConfig {
  const record = read_json_record(value);
  const capabilities = MODEL_AUTH_CAPABILITIES[auth];
  return {
    temperature: read_json_number(record["temperature"], DEFAULT_GENERATION_CONFIG.temperature),
    temperature_custom_enable:
      capabilities.generation && Boolean(record["temperature_custom_enable"]),
    top_p: read_json_number(record["top_p"], DEFAULT_GENERATION_CONFIG.top_p),
    top_p_custom_enable: capabilities.generation && Boolean(record["top_p_custom_enable"]),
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
    agent_search: is_search_provider_id(record["agent_search"]) ? record["agent_search"] : null,
    agent_media: read_model_selection_id(record["agent_media"]) || null,
  };
}

/** 保留可用等级。原等级失效时优先向下降档，再选最低可用思考等级，避免自动关闭思考。 */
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

/** 校验共享思考等级，具体模型支持范围由能力解析决定。 */
export function is_model_thinking_level(value: unknown): value is ModelThinkingLevel {
  return MODEL_THINKING_LEVEL_SET.has(value as ModelThinkingLevel);
}

/** 模型选择只接受裁剪后的字符串，空值交由用途规则处理。 */
function read_model_selection_id(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
