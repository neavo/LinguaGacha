import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/model-data-generated-at";
import { ANT_LING_MODELS } from "@earendil-works/pi-ai/providers/ant-ling.models";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { GOOGLE_VERTEX_MODELS } from "@earendil-works/pi-ai/providers/google-vertex.models";
import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { MINIMAX_CN_MODELS } from "@earendil-works/pi-ai/providers/minimax-cn.models";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { MOONSHOTAI_CN_MODELS } from "@earendil-works/pi-ai/providers/moonshotai-cn.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENCODE_MODELS } from "@earendil-works/pi-ai/providers/opencode.models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { QWEN_TOKEN_PLAN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan.models";
import { VERCEL_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/vercel-ai-gateway.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { PiCatalogModel } from "./pi-model-index";

type PiProviderEntry = Readonly<{
  models: Readonly<Record<string, PiCatalogModel>>; // 静态离线模型目录
  thirdParty?: true; // 聚合中转渠道标记，跨供应商匹配时优先级低于原厂
}>;

// 只加载已接入供应商的静态目录，避免引入完整的供应商运行时。
const PI_PROVIDERS = new Map<string, PiProviderEntry>([
  ["ant-ling", { models: ANT_LING_MODELS }],
  ["anthropic", { models: ANTHROPIC_MODELS }],
  ["deepseek", { models: DEEPSEEK_MODELS }],
  ["google", { models: GOOGLE_MODELS }],
  ["google-vertex", { models: GOOGLE_VERTEX_MODELS }],
  ["meta", { models: META_MODELS }],
  ["minimax-cn", { models: MINIMAX_CN_MODELS }],
  ["mistral", { models: MISTRAL_MODELS }],
  ["moonshotai-cn", { models: MOONSHOTAI_CN_MODELS }],
  ["openai", { models: OPENAI_MODELS }],
  ["opencode", { models: OPENCODE_MODELS, thirdParty: true }],
  ["opencode-go", { models: OPENCODE_GO_MODELS, thirdParty: true }],
  ["openrouter", { models: OPENROUTER_MODELS, thirdParty: true }],
  ["qwen-token-plan", { models: QWEN_TOKEN_PLAN_MODELS }],
  ["vercel-ai-gateway", { models: VERCEL_AI_GATEWAY_MODELS, thirdParty: true }],
  ["xai", { models: XAI_MODELS }],
  ["xiaomi", { models: XIAOMI_MODELS }],
  ["zai", { models: ZAI_MODELS }],
]);

export const PI_PROVIDER_IDS: readonly string[] = [...PI_PROVIDERS.keys()]; // 已接入静态目录与远端同步的上游供应商清单

/** 原厂目录在跨供应商的能力匹配中优先。 */
export function is_first_party_pi_provider(id: string): boolean {
  const entry = PI_PROVIDERS.get(id);
  return entry !== undefined && !entry.thirdParty;
}

/** 仅从静态目录读取离线能力，不导入完整供应商运行时实现。 */
export function read_builtin_pi_models(): readonly PiCatalogModel[] {
  return [...PI_PROVIDERS.values()].flatMap(({ models }) => Object.values(models));
}

// 缺少内置时间时允许远端提供带有效时间戳的目录。
export const PI_MODEL_DATA_GENERATED_AT = getBuiltinModelDataGeneratedAt() ?? 0;
