import type { JsonRecord } from "./json";
import type { ModelConfig } from "./model";

export const MODEL_AUTH_MODES = ["api_key", "chatgpt_oauth", "antigravity_acp"] as const; // 供应商支持的认证方式
export type ModelAuthMode = (typeof MODEL_AUTH_MODES)[number];

export const MODEL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "antigravity-acp",
] as const; // 应用支持的全部传输协议
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

export type ModelRequestPolicy = Readonly<{
  responses_audio_format?: "data_uri" | "audio_url";
  supports_reasoning_summary?: false;
}>;

export const MODEL_GROUPS = ["llm_preset", "llm_user"] as const; // 保存和展示共用此顺序。
export type ModelGroup = (typeof MODEL_GROUPS)[number];

export type ProviderRule = Readonly<{
  provider_id: string; // 应用内供应商唯一身份
  provider_id_pi: string; // 对应的 Pi SDK 上游供应商 ID，空串表示原创供应商
  name: string;
  name_zh: string;
  order: number;
  group: ModelGroup;
  auth: ModelAuthMode;

  protocol: ModelProtocol;
  urls: Readonly<Partial<Record<ModelProtocol, string>>>;

  api_key: string;
  model_id: string;
  thinking: Readonly<ModelConfig["thinking"]>;
  threshold: Readonly<ModelConfig["threshold"]>;
}>;
export type ModelProviderId = string;
export const DEFAULT_CUSTOM_PROVIDER_ID = "custom"; // 兜底自定义供应商模板 ID
export const NO_KEY_REQUIRED = "no_key_required"; // 免密钥本地服务的默认占位密钥
export const NO_MODEL_REQUIRED = "no_model_required"; // 自定义模板默认占位模型标识
export const CHATGPT_BASE_URL = "https://api.openai.com/v1"; // ChatGPT OAuth 固定根地址
export type ProviderIconSnapshot = Readonly<{ data_url: string; monochrome: boolean }>;
export type ProviderCatalogEntry = ProviderRule & Readonly<{ icon: ProviderIconSnapshot | null }>;

/** 校验配置或外部输入是否为受支持的供应商认证模式。 */
export function is_model_auth_mode(value: unknown): value is ModelAuthMode {
  return MODEL_AUTH_MODES.some((mode) => mode === value);
}

/** 读取旧配置时，协议必须属于应用支持的传输方式。 */
export function is_model_protocol(value: unknown): value is ModelProtocol {
  return MODEL_PROTOCOLS.some((protocol) => protocol === value);
}

/** 已加载的供应商以地址表声明支持的协议，空地址也可以表示本机连接。 */
export function supports_provider_protocol(
  rule: ProviderRule,
  value: unknown,
): value is ModelProtocol {
  return typeof value === "string" && Object.hasOwn(rule.urls, value);
}

/** 主干逻辑统一消费模板或快照的 `auth`；仅无目录的局部边界按供应商 ID 兜底。 */
export function resolve_model_auth_mode(
  model: Readonly<{ auth?: unknown; provider?: unknown }>,
): ModelAuthMode {
  if (is_model_auth_mode(model.auth)) return model.auth;
  if (model.provider === "chatgpt") return "chatgpt_oauth";
  if (model.provider === "antigravity") return "antigravity_acp";
  return "api_key";
}

/** 配置和传输层共用连接身份。已加载供应商仅接受其声明的协议。 */
export function read_model_connection(record: JsonRecord, rule?: ProviderRule) {
  const provider =
    rule?.provider_id ??
    ((typeof record["provider"] === "string" && record["provider"].trim()) ||
      DEFAULT_CUSTOM_PROVIDER_ID);
  const auth = rule?.auth ?? resolve_model_auth_mode({ auth: record["auth"], provider });
  const value = record["protocol"];
  const protocol = rule
    ? supports_provider_protocol(rule, value)
      ? value
      : rule.protocol
    : is_model_protocol(value)
      ? value
      : "openai-completions";
  return {
    provider,
    auth,
    protocol,
    api_url: auth === "api_key" ? String(record["api_url"] ?? "") : "",
    // 非 api_key 供应商不保留磁盘脏密钥；api_key 供应商读取旧空串时回落默认占位。
    api_key:
      auth === "api_key" ? String(record["api_key"] ?? "").trim() || rule?.api_key || "" : "",
    model_id: String(record["model_id"] ?? ""),
  };
}

/** 供应商只提供可选中文名，其他语言使用通用名。 */
export function get_provider_display_name(rule: ProviderRule, locale: string): string {
  return locale === "zh-CN" && rule.name_zh ? rule.name_zh : rule.name;
}

/** Sakura 供应商身份承载专用翻译语义，与传输协议无关。 */
export function is_sakura_model(model: Readonly<{ provider?: unknown }>): boolean {
  return model.provider === "sakura";
}

/** Google 两种传输共享请求字段和思考设置。 */
export function is_google_protocol(protocol: string) {
  return protocol === "google-generative-ai" || protocol === "google-vertex";
}
