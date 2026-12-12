import { read_json_string, type JsonRecord } from "./json";
import type { ModelConfig } from "./model";

export const MODEL_AUTH_MODES = ["key", "siwc", "agyacp"] as const; // 供应商支持的认证方式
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

/** 供应商级请求策略覆盖。 */
export type ModelRequestPolicy = Readonly<{
  responses_audio_format?: "data_uri"; // 部分 Responses 接口要求用 `data` 和 `format` 代替 `audio_url`
  supports_reasoning_summary?: false; // 显式声明不支持推理摘要
  prefer_video_for_audio?: boolean; // 纯音频直传时间轴容易漂移，优先封装黑帧视频
  user_agent?: string; // 供应商默认 User-Agent，用户自定义请求头仍优先覆盖
  default_body?: Readonly<JsonRecord>; // 供应商默认请求体字段，用户自定义请求体仍优先覆盖
}>;

export const MODEL_GROUPS = ["llm_preset", "llm_user"] as const; // 保存和展示共用此顺序。
export type ModelGroup = (typeof MODEL_GROUPS)[number];

/** 内置供应商模板规则。 */
export type ProviderRule = Readonly<{
  provider_id: string; // 应用内供应商唯一身份
  provider_id_pi: string; // 对应的 Pi SDK 上游供应商 ID，空串表示原创供应商
  name: string; // 通用显示名称
  name_zh: string; // 可选中文显示名称，空串回落 name
  order: number; // 目录展示排序权重
  group: ModelGroup; // 预设或用户供应商分组
  auth: ModelAuthMode; // 供应商认证模式

  protocol: ModelProtocol; // 默认传输协议
  urls: Readonly<Partial<Record<ModelProtocol, string>>>; // 支持的协议及各自默认根地址

  api_key: string; // 模板默认占位密钥（`key` 模式非空，账户制模式为空串）
  model_id: string; // 模板默认模型标识
  thinking: Readonly<ModelConfig["thinking"]>; // 模板默认思考配置
  threshold: Readonly<ModelConfig["threshold"]>; // 模板默认限流与切块阈值
}>;
export type ModelProviderId = string;
export const DEFAULT_CUSTOM_PROVIDER_ID = "custom"; // 兜底自定义供应商模板 ID
export const NO_URL_REQUIRED = "no_url_required"; // 本机协议或免地址服务的默认占位地址
export const NO_KEY_REQUIRED = "no_key_required"; // 免密钥服务的默认占位密钥
export const NO_MODEL_REQUIRED = "no_model_required"; // 自定义模板默认占位模型标识
export const CHATGPT_BASE_URL = "https://api.openai.com/v1"; // ChatGPT OAuth 固定根地址

/** 按认证模式声明可编辑的模型配置边界，供界面禁用态、领域归一化与后端写校验共用。 */
export type ModelAuthCapabilities = Readonly<{
  connection: boolean; // 允许编辑接口地址与接口密钥
  concurrency: boolean; // 允许编辑并发任务数与 RPM 限制
  output_token_limit: boolean; // 允许设置批量请求单次输出上限
  agent_limits: boolean; // 允许手动设置 Agent 上下文窗口与最大输出
  generation: boolean; // 允许覆写 temperature 与 top_p
  request_extras: boolean; // 允许配置自定义请求头与请求体
}>;

/** 各认证模式的字段能力常量表，作为前后端禁用态与写校验的唯一事实源。 */
export const MODEL_AUTH_CAPABILITIES: Readonly<Record<ModelAuthMode, ModelAuthCapabilities>> =
  Object.freeze({
    key: Object.freeze({
      connection: true,
      concurrency: true,
      output_token_limit: true,
      agent_limits: true,
      generation: true,
      request_extras: true,
    }),
    siwc: Object.freeze({
      connection: false,
      concurrency: true,
      output_token_limit: false,
      agent_limits: true,
      generation: false,
      request_extras: true,
    }),
    agyacp: Object.freeze({
      connection: false,
      concurrency: false,
      output_token_limit: false,
      agent_limits: false,
      generation: false,
      request_extras: false,
    }),
  });
export type ProviderIconSnapshot = Readonly<{ data_url: string; monochrome: boolean }>; // 供应商 SVG 图标快照
export type ProviderCatalogEntry = ProviderRule & Readonly<{ icon: ProviderIconSnapshot | null }>; // 附带图标的目录条目

/** 校验配置或外部输入是否为受支持的供应商认证模式。 */
function is_model_auth_mode(value: unknown): value is ModelAuthMode {
  return MODEL_AUTH_MODES.some((mode) => mode === value);
}

/** 读取旧配置时，协议必须属于应用支持的传输方式。 */
export function is_model_protocol(value: unknown): value is ModelProtocol {
  return MODEL_PROTOCOLS.some((protocol) => protocol === value);
}

/** 已加载的供应商以地址表声明支持的协议，`key` 模式须显式声明地址，`agyacp` 等本机协议地址为空。 */
export function supports_provider_protocol(
  rule: ProviderRule,
  value: unknown,
): value is ModelProtocol {
  return typeof value === "string" && Object.hasOwn(rule.urls, value);
}

/** 主干逻辑统一消费模板或快照的 `auth`；仅无目录的局部边界按供应商 ID 兜底。 */
function resolve_model_auth_mode(auth: unknown, provider: string): ModelAuthMode {
  if (is_model_auth_mode(auth)) return auth;
  if (provider === "chatgpt") return "siwc";
  if (provider === "antigravity") return "agyacp";
  return "key";
}

/** 配置和传输层共用连接身份。已加载供应商仅接受其声明的协议。 */
export function read_model_connection(record: JsonRecord, rule?: ProviderRule) {
  const provider =
    rule?.provider_id ??
    ((typeof record["provider"] === "string" && record["provider"].trim()) ||
      DEFAULT_CUSTOM_PROVIDER_ID);
  const auth = rule?.auth ?? resolve_model_auth_mode(record["auth"], provider);
  const value = record["protocol"];
  // 有目录规则时仅接受模板声明的协议，否则回退通用协议白名单。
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
    // 非 `key` 供应商始终显式回显模板固定地址与占位密钥；`key` 供应商读取旧空串时按模板默认值回落。
    api_url:
      auth === "key"
        ? read_json_string(record["api_url"]).trim() || rule?.urls[protocol] || ""
        : (rule?.urls[protocol] ??
          (protocol === "antigravity-acp" ? NO_URL_REQUIRED : CHATGPT_BASE_URL)),
    api_key:
      auth === "key"
        ? read_json_string(record["api_key"]).trim() || rule?.api_key || ""
        : rule?.api_key || NO_KEY_REQUIRED,
    model_id: read_json_string(record["model_id"]),
  };
}

/** 供应商只提供可选中文名，其他语言使用通用名。 */
export function get_provider_display_name(rule: ProviderRule, locale: string): string {
  return locale === "zh-CN" && rule.name_zh ? rule.name_zh : rule.name;
}

export const DEDICATED_TRANSLATION_PROVIDERS = ["sakura", "hy-mt3", "index-translate"] as const; // 使用专用中文提示词与纯文本逐行协议的翻译模型供应商
export type DedicatedTranslationProvider = (typeof DEDICATED_TRANSLATION_PROVIDERS)[number];

/** 识别专用翻译模型供应商身份，与传输协议无关。 */
export function resolve_dedicated_translation_provider(
  model: Readonly<{ provider?: unknown }>,
): DedicatedTranslationProvider | null {
  return DEDICATED_TRANSLATION_PROVIDERS.find((provider) => provider === model.provider) ?? null;
}

/** 判断模型是否走专用翻译模型链路（纯文本逐行协议、跳过云端能力目录匹配）。 */
export function is_dedicated_translation_model(model: Readonly<{ provider?: unknown }>): boolean {
  return resolve_dedicated_translation_provider(model) !== null;
}

/** Google 两种传输共享请求字段和思考设置。 */
export function is_google_protocol(protocol: string) {
  return protocol === "google-generative-ai" || protocol === "google-vertex";
}
