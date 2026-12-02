import { read_json_number, read_json_record, type JsonRecord } from "./json";
import { normalize_model_agent_config, type ModelAgentConfig } from "./model-agent";

import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  get_model_request_format,
  is_model_protocol,
  supports_provider_protocol,
  type ProviderRule,
  type ModelProviderId,
  type ModelProtocol,
} from "./model-provider";
export * from "./model-provider";

/** 配置、API 与运行时共用的模型执行用途。 */
export const MODEL_USAGES = ["translation", "agent"] as const;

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

export type ModelUsage = (typeof MODEL_USAGES)[number];

/** 可跟随用途以 null 表示跟随，失效选择也恢复为 null。 */
export const AGENT_FUNCTION_USAGES = ["agent_batch_translation", "agent_media"] as const;
export type AgentFunctionUsage = (typeof AGENT_FUNCTION_USAGES)[number];
/** 批量工具只允许按这些用途解析用户配置。 */
export const AGENT_MODEL_USAGES = ["agent", "batch_translation", "media"] as const;
export type AgentModelUsage = (typeof AGENT_MODEL_USAGES)[number];

/** 执行用途与可跟随主控的子模型偏好。 */
export type ModelSelection = {
  translation: string;
  agent: string;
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
  concurrency_limit: number; // 并发限制；与 RPM 均为 0 时自动探测，仅此项为 0 时取 RPM。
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

/** 网络、日志和模型配置共用连接字段的缺省规则，读取连接无需构造任务参数。 */
export function read_model_connection(record: JsonRecord, rule?: ProviderRule) {
  const provider =
    rule?.provider_id ??
    ((typeof record["provider"] === "string" && record["provider"].trim()) ||
      DEFAULT_CUSTOM_PROVIDER_ID);
  const value = record["protocol"];
  const protocol = rule
    ? supports_provider_protocol(rule, value)
      ? value
      : rule.default_protocol
    : is_model_protocol(value)
      ? value
      : "openai-completions";
  return {
    provider,
    protocol,
    api_url: String(record["api_url"] ?? ""),
    api_key: String(record["api_key"] ?? "").trim(),
    model_id: String(record["model_id"] ?? ""),
  };
}

/**
 * Model 是模型页、设置文件和任务 worker 共享的模型配置实体
 */
export class Model implements ModelConfig {
  public readonly id: string; // 模型 ID
  public readonly provider: ModelProviderId; // 供应商身份
  public readonly name: string; // 显示名称
  public readonly protocol: ModelProtocol; // 请求协议
  public readonly api_url: string; // API 地址
  public readonly api_key: string; // API Key
  public readonly model_id: string; // 服务商模型 ID
  public readonly agent: ModelAgentConfig; // 0 表示自动的 Agent 容量配置
  public readonly request: ModelRequestConfig; // 请求层配置快照
  public readonly threshold: ModelThresholdConfig; // 阈值配置快照
  public readonly thinking: ModelThinkingConfig; // 思考等级配置快照
  public readonly generation: ModelGenerationConfig; // 生成参数配置快照

  /** 保存已归一的模型快照，配置对象由 from_json 建立。 */
  private constructor(fields: ModelConfig) {
    this.id = fields.id;
    this.provider = fields.provider;
    this.name = fields.name;
    this.protocol = fields.protocol;
    this.api_url = fields.api_url;
    this.api_key = fields.api_key;
    this.model_id = fields.model_id;
    this.agent = fields.agent;
    this.request = fields.request;
    this.threshold = fields.threshold;
    this.thinking = fields.thinking;
    this.generation = fields.generation;
  }

  /**
   * 从设置记录补齐任务、请求及生成参数的默认值
   */
  public static from_json(payload: unknown, fallback_id: string, rule?: ProviderRule): Model {
    const record = read_json_record(payload);
    const connection = read_model_connection(record, rule);
    const threshold = Model.normalize_threshold_config(record["threshold"]);
    if (rule?.max_concurrency !== undefined)
      threshold.concurrency_limit = Math.min(
        rule.max_concurrency,
        Math.max(0, Math.trunc(threshold.concurrency_limit)),
      );
    const agent = normalize_model_agent_config(record["agent"]).config;
    return new Model({
      id: String(record["id"] ?? fallback_id),
      ...connection,
      name: String(record["name"] ?? ""),
      agent,
      request: Model.normalize_request_config(connection.protocol, record["request"]),
      threshold,
      thinking: Model.normalize_thinking_config(record["thinking"]),
      generation: Model.normalize_generation_config(record["generation"]),
    });
  }

  /** 输出与领域对象脱离引用的模型设置 JSON，供跨进程和任务 worker 消费。 */
  public to_json(): ModelConfig {
    return structuredClone({
      id: this.id,
      provider: this.provider,
      name: this.name,
      protocol: this.protocol,
      api_url: this.api_url,
      api_key: this.api_key,
      model_id: this.model_id,
      agent: this.agent,
      request: this.request,
      threshold: this.threshold,
      thinking: this.thinking,
      generation: this.generation,
    });
  }

  /**
   * 旧模型配置缺失 thinking 时按关闭推理处理
   */
  public static normalize_thinking_level(value: unknown): ModelThinkingLevel {
    return is_model_thinking_level(value) ? value : "OFF";
  }

  /** 补齐请求配置并复制扩展对象，隔离调用方的嵌套引用。 */
  private static normalize_request_config(
    protocol: ModelProtocol,
    value: unknown,
  ): ModelRequestConfig {
    const record = read_json_record(value);
    return {
      ...record,
      speed_level: normalize_model_speed_level(protocol, record["speed_level"]),
      extra_headers: { ...read_json_record(record["extra_headers"]) },
      extra_body: { ...read_json_record(record["extra_body"]) },
      extra_headers_custom_enable: Boolean(record["extra_headers_custom_enable"]),
      extra_body_custom_enable: Boolean(record["extra_body_custom_enable"]),
    };
  }

  /** 将请求阈值收敛为有限数值，缺失项采用领域默认值。 */
  private static normalize_threshold_config(value: unknown): ModelThresholdConfig {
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
      concurrency_limit: read_json_number(
        record["concurrency_limit"],
        DEFAULT_MODEL_THRESHOLD_CONFIG.concurrency_limit,
      ),
    };
  }

  /** 将保存配置中的等级收窄到共享思考值域。 */
  private static normalize_thinking_config(value: unknown): ModelThinkingConfig {
    const record = read_json_record(value);
    return {
      level: Model.normalize_thinking_level(record["level"]),
    };
  }

  /** 分别归一生成参数及其启用标志。 */
  private static normalize_generation_config(value: unknown): ModelGenerationConfig {
    const record = read_json_record(value);
    return {
      temperature: read_json_number(record["temperature"], DEFAULT_GENERATION_CONFIG.temperature),
      temperature_custom_enable: Boolean(record["temperature_custom_enable"]),
      top_p: read_json_number(record["top_p"], DEFAULT_GENERATION_CONFIG.top_p),
      top_p_custom_enable: Boolean(record["top_p_custom_enable"]),
    };
  }
}

/** 配置、API 与执行解析共用同一模型用途形状，未知键不会进入运行时。 */
export function normalize_model_selection(value: unknown): ModelSelection {
  const record = read_json_record(value);
  return {
    translation: read_model_selection_id(record["translation"]),
    agent: read_model_selection_id(record["agent"]),
    agent_media: read_model_selection_id(record["agent_media"]) || null,
    agent_batch_translation: read_model_selection_id(record["agent_batch_translation"]) || null,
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
