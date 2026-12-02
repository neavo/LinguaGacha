import type { ModelThinkingLevel } from "./model";

export const MODEL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "siwc",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "sakura",
  "antigravity-acp",
] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

/** ChatGPT OAuth 使用专有协议身份，在线上传输时复用 Responses 格式。 */
export function get_model_request_format(protocol: ModelProtocol) {
  return protocol === "siwc" ? "openai-responses" : protocol;
}

export const ACP_MAX_CONCURRENCY = 4;
export type ModelRequestPolicy = Readonly<{
  responses_audio_format?: "data_uri" | "audio_url";
  supports_reasoning_summary?: false;
}>;
export type ProviderRule = Readonly<{
  name: string;
  provider_id: string; // 应用内供应商唯一身份
  provider_id_pi: string; // 对应的 Pi SDK 上游供应商 ID，空串表示原创供应商
  order: number;
  name_zh?: string;
  preset?: boolean;
  add_on_init?: boolean;
  max_concurrency?: number;
  threshold?: Readonly<{
    input_token_limit?: number;
    output_token_limit?: number;
    concurrency_limit?: number;
  }>;
  model_id: string;
  default_thinking_level?: ModelThinkingLevel;
  default_protocol: ModelProtocol;
  urls: Readonly<Partial<Record<ModelProtocol, string>>>;
}>;
export type ModelProviderId = string;
export const DEFAULT_CUSTOM_PROVIDER_ID = "custom";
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

/** 供应商只提供可选中文名，其他语言使用通用名。 */
export function get_provider_display_name(rule: ProviderRule, locale: string): string {
  return locale === "zh-CN" && rule.name_zh ? rule.name_zh : rule.name;
}

/** 设置页和任务选择器共用预设分组。 */
export function get_provider_group(rule: ProviderRule): ModelGroup {
  return rule.preset ? "preset" : "custom";
}
/** 本机 CLI 和 ChatGPT 各自持有凭据，其余供应商由配置提供密钥。 */
export function get_model_access(model: Readonly<{ provider?: unknown }>) {
  return model.provider === "chatgpt" || model.provider === "antigravity"
    ? model.provider
    : "api_key";
}
