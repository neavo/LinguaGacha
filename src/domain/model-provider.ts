import type { ModelThinkingLevel } from "./model";

export const MODEL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "sakura",
  "antigravity-acp",
] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

export const ACP_MAX_CONCURRENCY = 4;
export type ModelRequestPolicy = Readonly<{
  responses_audio_format?: "data_uri" | "audio_url";
  supports_reasoning_summary?: false;
}>;
export type ProviderRule = Readonly<{
  name: string;
  name_key?: "zhipu" | "moonshot" | "aliyun" | "volcengine" | "stepfun" | "custom";
  max_concurrency?: number;
  threshold?: Readonly<{
    input_token_limit?: number;
    output_token_limit?: number;
    concurrency_limit?: number;
  }>;
  catalog_provider?: string;
  responses_policy?: ModelRequestPolicy;
  model_id: string;
  pi_provider: string | null;
  default_thinking_level?: ModelThinkingLevel;
  default_protocol: ModelProtocol;
  urls: Readonly<Partial<Record<ModelProtocol, string>>>;
}>;
/** 支持的协议与默认地址共用同一张表，模型配置仅保存供应商身份与当前选择。 */
const PROVIDERS = {
  chatgpt: {
    name: "ChatGPT",
    model_id: "gpt-6-luna",
    pi_provider: null,
    catalog_provider: "openai",
    default_protocol: "openai-responses",
    urls: { "openai-responses": "https://api.openai.com/v1" },
  },
  antigravity: {
    max_concurrency: ACP_MAX_CONCURRENCY,
    threshold: { output_token_limit: 0, concurrency_limit: ACP_MAX_CONCURRENCY },
    name: "Antigravity",
    default_thinking_level: "HIGH",
    model_id: "gemini-4-hydrogen",
    pi_provider: null,
    default_protocol: "antigravity-acp",
    urls: { "antigravity-acp": "" },
  },
  openai: {
    name: "OpenAI",
    model_id: "gpt-6-luna",
    pi_provider: "openai",
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://api.openai.com/v1",
      "openai-completions": "https://api.openai.com/v1",
    },
  },
  google: {
    name: "Google",
    model_id: "gemini-3.8-flash",
    pi_provider: "google",
    default_protocol: "google-generative-ai",
    urls: { "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta" },
  },
  "google-vertex": {
    name: "Google Vertex",
    model_id: "gemini-3.8-flash",
    pi_provider: "google-vertex",
    default_protocol: "google-vertex",
    urls: { "google-vertex": "https://aiplatform.googleapis.com/v1" },
  },
  anthropic: {
    name: "Anthropic",
    model_id: "claude-sonnet-5-5",
    pi_provider: "anthropic",
    default_protocol: "anthropic-messages",
    urls: { "anthropic-messages": "https://api.anthropic.com" },
  },
  xai: {
    name: "xAI",
    model_id: "grok-4.6",
    pi_provider: "xai",
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://api.x.ai/v1",
      "openai-completions": "https://api.x.ai/v1",
    },
  },
  xiaomi: {
    name: "MiMo",
    model_id: "mimo-v2.6-flash",
    pi_provider: "xiaomi",
    default_protocol: "openai-completions",
    urls: { "openai-completions": "https://api.xiaomimimo.com/v1" },
  },
  mistral: {
    name: "Mistral",
    model_id: "mistral-large-latest",
    pi_provider: "mistral",
    default_protocol: "mistral-conversations",
    urls: { "mistral-conversations": "https://api.mistral.ai" },
  },
  "minimax-cn": {
    name: "MiniMax",
    model_id: "MiniMax-M3",
    pi_provider: "minimax-cn",
    default_protocol: "anthropic-messages",
    urls: { "anthropic-messages": "https://api.minimaxi.com/anthropic" },
  },
  deepseek: {
    name: "DeepSeek",
    model_id: "deepseek-flash",
    pi_provider: "deepseek",
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://api.deepseek.com",
      "openai-completions": "https://api.deepseek.com",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    },
  },
  openrouter: {
    name: "OpenRouter",
    model_id: "openai/gpt-5.4",
    pi_provider: "openrouter",
    default_protocol: "openai-completions",
    urls: {
      "openai-completions": "https://openrouter.ai/api/v1",
      "anthropic-messages": "https://openrouter.ai/api",
    },
  },
  "opencode-go": {
    name: "OpenCode Go",
    model_id: "gpt-6-luna",
    pi_provider: "opencode-go",
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://opencode.ai/inference/go/openai/v1",
      "openai-completions": "https://opencode.ai/inference/go/openai/v1",
      "anthropic-messages": "https://opencode.ai/inference/go/anthropic",
      "google-generative-ai": "https://opencode.ai/inference/go/google/v1beta",
    },
  },
  opencode: {
    name: "OpenCode Zen",
    model_id: "gpt-6-luna",
    pi_provider: "opencode",
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://opencode.ai/inference/openai/v1",
      "openai-completions": "https://opencode.ai/inference/openai/v1",
      "anthropic-messages": "https://opencode.ai/inference/anthropic",
      "google-generative-ai": "https://opencode.ai/inference/google/v1beta",
    },
  },
  zhipu: {
    name_key: "zhipu",
    catalog_provider: "zai-coding-cn",
    name: "Zhipu",
    model_id: "glm-5.3-flash",
    pi_provider: null,
    default_protocol: "openai-completions",
    urls: { "openai-completions": "https://open.bigmodel.cn/api/paas/v4" },
  },
  aliyun: {
    name_key: "aliyun",
    responses_policy: { responses_audio_format: "data_uri" },
    name: "Aliyun",
    model_id: "qwen3.7-plus",
    pi_provider: null,
    default_protocol: "openai-completions",
    urls: {
      "openai-completions": "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "openai-responses": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    },
  },
  "moonshotai-cn": {
    name_key: "moonshot",
    name: "Moonshot",
    model_id: "kimi-k3",
    pi_provider: "moonshotai-cn",
    default_protocol: "openai-completions",
    urls: { "openai-completions": "https://api.moonshot.cn/v1" },
  },
  volcengine: {
    name_key: "volcengine",
    responses_policy: { responses_audio_format: "audio_url", supports_reasoning_summary: false },
    name: "Volcengine",
    model_id: "doubao-seed-evolving",
    pi_provider: null,
    default_protocol: "openai-responses",
    urls: {
      "openai-responses": "https://ark.cn-beijing.volces.com/api/v3",
      "openai-completions": "https://ark.cn-beijing.volces.com/api/v3",
    },
  },
  stepfun: {
    name_key: "stepfun",
    name: "StepFun",
    model_id: "step-3.7-flash",
    pi_provider: null,
    default_protocol: "openai-completions",
    urls: { "openai-completions": "https://api.stepfun.com/v1" },
  },
  sakura: {
    threshold: { input_token_limit: 384, output_token_limit: 768 },
    name: "SakuraLLM",
    model_id: "no_model_required",
    pi_provider: null,
    default_protocol: "sakura",
    urls: { sakura: "http://127.0.0.1:8080" },
  },
  custom: {
    name_key: "custom",
    name: "Custom Provider",
    model_id: "",
    pi_provider: null,
    default_protocol: "openai-completions",
    urls: {
      "openai-completions": "https://api.openai.com/v1",
      "openai-responses": "https://api.openai.com/v1",
      "anthropic-messages": "https://api.anthropic.com",
      "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
      "google-vertex": "https://aiplatform.googleapis.com/v1",
    },
  },
} as const satisfies Record<string, ProviderRule>;
export type ModelProviderId = keyof typeof PROVIDERS;

/** 启动时按此顺序补齐固定预设。 */
export const PRESET_PROVIDERS = [
  "chatgpt",
  "antigravity",
  "sakura",
] as const satisfies readonly ModelProviderId[];

export const MODEL_GROUPS = ["preset", "custom"] as const;
export type ModelGroup = (typeof MODEL_GROUPS)[number];
export const MODEL_PROVIDERS = Object.keys(PROVIDERS) as ModelProviderId[];

/** 磁盘记录和 API 输入只接受目录中声明的供应商。 */
export function is_model_provider(value: unknown): value is ModelProviderId {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}
/** 同一条规则供设置、请求和菜单读取。 */
export function get_provider_rule(provider: ModelProviderId): ProviderRule {
  return PROVIDERS[provider];
}
/** 只接受该供应商实际声明的协议，用于收窄设置与页面输入。 */
export function supports_protocol(
  provider: ModelProviderId,
  protocol: unknown,
): protocol is ModelProtocol {
  return typeof protocol === "string" && Object.hasOwn(PROVIDERS[provider].urls, protocol);
}
/** 本机 CLI 和 ChatGPT 各自持有凭据，其余供应商由配置提供密钥。 */
export function get_model_access(model: Readonly<{ provider?: unknown }>) {
  return model.provider === "chatgpt" || model.provider === "antigravity"
    ? model.provider
    : "api_key";
}
/** 预设分组独立于模型的凭据来源。 */
export function get_model_group(model: Readonly<{ provider?: unknown }>): ModelGroup {
  return PRESET_PROVIDERS.some((provider) => provider === model.provider) ? "preset" : "custom";
}
export const PROTOCOL_NAMES: Readonly<Record<ModelProtocol, string>> = {
  "openai-completions": "OpenAI Chat",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Gemini",
  "google-vertex": "Google Vertex",
  "mistral-conversations": "Mistral",
  sakura: "SakuraLLM",
  "antigravity-acp": "Antigravity ACP",
};
