import { DEFAULT_SEARCH_PROVIDER_ID, is_search_provider_id, type SearchProviderId } from "./search";
import { resolve_app_locale } from "./app-language";
import { read_json_integer, read_json_number, read_json_record, type JsonRecord } from "./json";
import { normalize_model_agent_config, type ModelAgentConfig } from "./model-agent";

import {
  read_model_connection,
  get_provider_display_name,
  get_model_request_format,
  type ProviderRule,
  type ModelProviderId,
  type ModelProtocol,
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

export function supports_model_speed_level(protocol: ModelProtocol): boolean {
  return get_model_request_format(protocol) === "openai-responses";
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

type ModelRequestConfig = {
  speed_level: ModelSpeedLevel; // Responses 请求服务档位，与思考等级独立。
  extra_headers: JsonRecord; // 请求层额外 headers
  extra_headers_custom_enable: boolean; // 是否启用自定义 headers
  extra_body: JsonRecord; // 请求层额外 body
  extra_body_custom_enable: boolean; // 是否启用自定义 body
};

type ModelThresholdConfig = {
  input_token_limit: number; // 输入 token 限制
  output_token_limit: number; // 输出 token 限制
  rpm_limit: number; // 每分钟请求数限制，0 表示按并发额度控制默认发起节奏。
  concurrency_limit: number; // 并发限制；0 时由批量请求调度器决定。
};

type ModelThinkingConfig = {
  level: ModelThinkingLevel; // 思考等级
};

type ModelGenerationConfig = {
  temperature: number; // 温度
  temperature_custom_enable: boolean; // 是否启用自定义温度
  top_p: number; // Top P
  top_p_custom_enable: boolean; // 是否启用自定义 Top P
};

/** 领域模型的纯数据形状，供设置、任务和模型管理协议传递。 */
export type ModelConfig = {
  id: string;
  provider: ModelProviderId;
  name: string;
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

/** 新增与重置共用供应商默认值，调用方决定配置身份。 */
export function create_provider_model(
  rule: ProviderRule,
  id: string,
  app_language: unknown,
  settings?: JsonRecord,
) {
  return normalize_model_config(
    {
      protocol: rule.protocol,
      name: get_provider_display_name(rule, resolve_app_locale(app_language)),
      model_id: rule.model_id,
      api_url: rule.urls[rule.protocol],
      api_key: rule.api_key,
      thinking: rule.thinking,
      threshold: rule.threshold,
      ...settings,
      id,
      provider: rule.provider_id,
    },
    id,
    rule,
  );
}

/** 从设置记录生成一次执行所需的独立模型快照。 */
export function normalize_model_config(
  payload: unknown,
  fallback_id: string,
  rule?: ProviderRule,
): ModelConfig {
  const record = read_json_record(payload);
  const connection = read_model_connection(record, rule);
  return {
    id: String(record["id"] ?? fallback_id),
    ...connection,
    name: String(record["name"] ?? ""),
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

/** 补齐请求配置并复制扩展对象，隔离调用方的嵌套引用。 */
function normalize_request_config(protocol: ModelProtocol, value: unknown): ModelRequestConfig {
  const record = read_json_record(value);
  return {
    speed_level: normalize_model_speed_level(protocol, record["speed_level"]),
    extra_headers: structuredClone(read_json_record(record["extra_headers"])),
    extra_body: structuredClone(read_json_record(record["extra_body"])),
    extra_headers_custom_enable: Boolean(record["extra_headers_custom_enable"]),
    extra_body_custom_enable: Boolean(record["extra_body_custom_enable"]),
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
