import type { Api, Provider, ProviderStreams } from "@earendil-works/pi-ai";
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
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { OPENCODE_MODELS } from "@earendil-works/pi-ai/providers/opencode.models";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { QWEN_TOKEN_PLAN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan.models";
import { VERCEL_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/vercel-ai-gateway.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { PiCatalogModel } from "./pi-model-index";

declare const __PI_MODEL_DATA_GENERATED_AT__: number;

type PiProviderEntry = {
  readonly models: Readonly<Record<string, PiCatalogModel>>; // 静态离线模型目录
  readonly create?: () => Provider; // 仅存在自定义流包装的供应商保留原生工厂，其余直走协议适配器。
  readonly thirdParty?: true; // 聚合中转渠道标记，跨供应商匹配时优先级低于原厂
  native?: Readonly<{ provider: Provider; apis: ReadonlySet<Api> }>; // 首次原生请求后复用。
};

// 静态目录提供离线能力；仅 `opencode` / `opencode-go` 带自定义会话头包装，其余协议复用 `PI_ADAPTERS`。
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
  ["opencode", { create: opencodeProvider, models: OPENCODE_MODELS, thirdParty: true }],
  ["opencode-go", { create: opencodeGoProvider, models: OPENCODE_GO_MODELS, thirdParty: true }],
  ["openrouter", { models: OPENROUTER_MODELS, thirdParty: true }],
  ["qwen-token-plan", { models: QWEN_TOKEN_PLAN_MODELS }],
  ["vercel-ai-gateway", { models: VERCEL_AI_GATEWAY_MODELS, thirdParty: true }],
  ["xai", { models: XAI_MODELS }],
  ["xiaomi", { models: XIAOMI_MODELS }],
  ["zai", { models: ZAI_MODELS }],
]);

export const PI_PROVIDER_IDS: readonly string[] = [...PI_PROVIDERS.keys()]; // 已接入静态目录与远端同步的上游供应商清单

/** 原厂目录在跨供应商的思考能力匹配中优先。 */
export function is_first_party_pi_provider(id: string): boolean {
  const entry = PI_PROVIDERS.get(id);
  return entry !== undefined && !entry.thirdParty;
}

/** 仅从静态目录读取离线能力，启动时无需创建原生供应商。 */
export function read_builtin_pi_models(): readonly PiCatalogModel[] {
  return [...PI_PROVIDERS.values()].flatMap(({ models }) => Object.values(models));
}

// 构建配置只注入 SDK 的目录生成时间，运行时不导入 `providers/all`。
export const PI_MODEL_DATA_GENERATED_AT = __PI_MODEL_DATA_GENERATED_AT__;

/** 按需创建带自定义流包装的原生供应商，其余协议交给通用适配器。 */
export function resolve_pi_provider_streams(id: string, api: Api): ProviderStreams | undefined {
  const entry = PI_PROVIDERS.get(id);
  if (entry?.create === undefined) return undefined;
  if (entry.native === undefined) {
    const provider = entry.create();
    entry.native = { provider, apis: new Set(provider.getModels().map((model) => model.api)) };
  }
  return entry.native.apis.has(api) ? entry.native.provider : undefined;
}
