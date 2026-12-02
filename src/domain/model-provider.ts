import type { JsonRecord } from "./json";
import type { ModelConfig } from "./model";

export const MODEL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "siwc",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "antigravity-acp",
] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

/** ChatGPT OAuth 使用专有协议身份，在线上传输时复用 Responses 格式。 */
export function get_model_request_format(protocol: ModelProtocol) {
  return protocol === "siwc" ? "openai-responses" : protocol;
}

/** Antigravity 自动模式使用固定并发；设置页与调度器共享同一产品规则。 */
export const ANTIGRAVITY_AUTO_CONCURRENCY = 4;

export type ModelRequestPolicy = Readonly<{
  responses_audio_format?: "data_uri" | "audio_url";
  supports_reasoning_summary?: false;
}>;
export type ProviderRule = Readonly<{
  provider_id: string; // 应用内供应商唯一身份
  provider_id_pi: string; // 对应的 Pi SDK 上游供应商 ID，空串表示原创供应商
  name: string;
  name_zh: string;
  order: number;
  preset: boolean;
  add_on_init: boolean;

  protocol: ModelProtocol;
  urls: Readonly<Partial<Record<ModelProtocol, string>>>;

  api_key: string;
  model_id: string;
  thinking: Readonly<ModelConfig["thinking"]>;
  threshold: Readonly<ModelConfig["threshold"]>;
}>;
export type ModelProviderId = string;
export const DEFAULT_CUSTOM_PROVIDER_ID = "custom";
export const NO_KEY_REQUIRED = "no_key_required";
export const CHATGPT_BASE_URL = "https://api.openai.com/v1";
export type ProviderIconSnapshot = Readonly<{ data_url: string; monochrome: boolean }>;
export type ProviderCatalogEntry = ProviderRule & Readonly<{ icon: ProviderIconSnapshot | null }>;
export const MODEL_GROUPS = ["preset", "custom"] as const;
export type ModelGroup = (typeof MODEL_GROUPS)[number];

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

/** 配置和传输层共用连接身份。已加载供应商仅接受其声明的协议。 */
export function read_model_connection(record: JsonRecord, rule?: ProviderRule) {
  const provider =
    rule?.provider_id ??
    ((typeof record["provider"] === "string" && record["provider"].trim()) ||
      DEFAULT_CUSTOM_PROVIDER_ID);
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
    protocol,
    api_url: String(record["api_url"] ?? ""),
    // 非 api_key 供应商不保留磁盘脏密钥；api_key 供应商读取旧空串时回落默认占位。
    api_key:
      get_model_access({ provider }) === "api_key"
        ? String(record["api_key"] ?? "").trim() || rule?.api_key || ""
        : "",
    model_id: String(record["model_id"] ?? ""),
  };
}

/** 供应商只提供可选中文名，其他语言使用通用名。 */
export function get_provider_display_name(rule: ProviderRule, locale: string): string {
  return locale === "zh-CN" && rule.name_zh ? rule.name_zh : rule.name;
}

/** 设置页和任务选择器共用预设分组。 */
export function get_provider_group(rule: ProviderRule): ModelGroup {
  return rule.preset ? "preset" : "custom";
}

/** Sakura 供应商身份承载专用翻译语义，与传输协议无关。 */
export function is_sakura_model(model: Readonly<{ provider?: unknown }>): boolean {
  return model.provider === "sakura";
}

/** 本机 CLI 和 ChatGPT 各自持有凭据，其余供应商由配置提供密钥。 */
export function get_model_access(model: Readonly<{ provider?: unknown }>) {
  return model.provider === "chatgpt" || model.provider === "antigravity"
    ? model.provider
    : "api_key";
}

/** Google 两种传输共享请求字段和思考设置。 */
export function is_google_protocol(protocol: string) {
  return protocol === "google-generative-ai" || protocol === "google-vertex";
}
