import type { Api, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { antLingProvider } from "@earendil-works/pi-ai/providers/ant-ling";
import { ANT_LING_MODELS } from "@earendil-works/pi-ai/providers/ant-ling.models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { GOOGLE_VERTEX_MODELS } from "@earendil-works/pi-ai/providers/google-vertex.models";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { MINIMAX_CN_MODELS } from "@earendil-works/pi-ai/providers/minimax-cn.models";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { MOONSHOTAI_CN_MODELS } from "@earendil-works/pi-ai/providers/moonshotai-cn.models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { OPENCODE_MODELS } from "@earendil-works/pi-ai/providers/opencode.models";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { qwenTokenPlanProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan";
import { QWEN_TOKEN_PLAN_MODELS } from "@earendil-works/pi-ai/providers/qwen-token-plan.models";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { XIAOMI_MODELS } from "@earendil-works/pi-ai/providers/xiaomi.models";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { ZAI_MODELS } from "@earendil-works/pi-ai/providers/zai.models";
import type { PiCatalogModel } from "./pi-model-index";

type PiProviderEntry = {
  readonly create: () => Provider;
  readonly models: Readonly<Record<string, PiCatalogModel>>;
  readonly thirdParty?: true;
  native?: Readonly<{ provider: Provider; apis: ReadonlySet<Api> }>; // 首次原生请求后复用。
};

// 目录和传输共用供应商范围，原生工厂让请求随 SDK 继承供应商的传输包装。
const PI_PROVIDERS = new Map<string, PiProviderEntry>([
  ["ant-ling", { create: antLingProvider, models: ANT_LING_MODELS }],
  ["anthropic", { create: anthropicProvider, models: ANTHROPIC_MODELS }],
  ["deepseek", { create: deepseekProvider, models: DEEPSEEK_MODELS }],
  ["google", { create: googleProvider, models: GOOGLE_MODELS }],
  ["google-vertex", { create: googleVertexProvider, models: GOOGLE_VERTEX_MODELS }],
  ["meta", { create: metaProvider, models: META_MODELS }],
  ["minimax-cn", { create: minimaxCnProvider, models: MINIMAX_CN_MODELS }],
  ["mistral", { create: mistralProvider, models: MISTRAL_MODELS }],
  ["moonshotai-cn", { create: moonshotaiCnProvider, models: MOONSHOTAI_CN_MODELS }],
  ["openai", { create: openaiProvider, models: OPENAI_MODELS }],
  ["opencode", { create: opencodeProvider, models: OPENCODE_MODELS, thirdParty: true }],
  ["opencode-go", { create: opencodeGoProvider, models: OPENCODE_GO_MODELS, thirdParty: true }],
  ["openrouter", { create: openrouterProvider, models: OPENROUTER_MODELS, thirdParty: true }],
  ["qwen-token-plan", { create: qwenTokenPlanProvider, models: QWEN_TOKEN_PLAN_MODELS }],
  ["xai", { create: xaiProvider, models: XAI_MODELS }],
  ["xiaomi", { create: xiaomiProvider, models: XIAOMI_MODELS }],
  ["zai", { create: zaiProvider, models: ZAI_MODELS }],
]);

export const PI_PROVIDER_IDS: readonly string[] = [...PI_PROVIDERS.keys()];

/** 原厂目录在跨供应商的思考能力匹配中优先。 */
export function is_first_party_pi_provider(id: string): boolean {
  const entry = PI_PROVIDERS.get(id);
  return entry !== undefined && !entry.thirdParty;
}

/** 仅从静态目录读取离线能力，启动时无需创建原生供应商。 */
export function read_builtin_pi_models(): readonly PiCatalogModel[] {
  return [...PI_PROVIDERS.values()].flatMap(({ models }) => Object.values(models));
}

// 只取 SDK 的目录生成时间。构建时应裁掉 `providers/all` 中未使用的模型数据。
export const PI_MODEL_DATA_GENERATED_AT = getBuiltinModelDataGeneratedAt() ?? 0;

/** 按需创建原生供应商。旧协议或额外开放的协议交给通用适配器。 */
export function resolve_pi_provider_streams(id: string, api: Api): ProviderStreams | undefined {
  const entry = PI_PROVIDERS.get(id);
  if (entry === undefined) return undefined;
  if (entry.native === undefined) {
    const provider = entry.create();
    entry.native = { provider, apis: new Set(provider.getModels().map((model) => model.api)) };
  }
  return entry.native.apis.has(api) ? entry.native.provider : undefined;
}
