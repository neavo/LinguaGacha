import type { ModelProviderCatalogReader } from "../model/model-provider-catalog";
import { create_provider_model } from "../model/model-defaults";
import { resolve_model_base_url } from "../../domain/model-endpoint";
import type { JsonRecord } from "../../domain/json";
import {
  Model,
  normalize_model_selection,
  type ModelConfig,
  type ModelSelection,
} from "../../domain/model";
import {
  supports_provider_protocol,
  type ModelProviderId,
  type ModelProtocol,
} from "../../domain/model-provider";

const LEGACY_PROTOCOL: Readonly<Record<string, ModelProtocol>> = {
  OpenAI: "openai-completions",
  OpenAIResponses: "openai-responses",
  Anthropic: "anthropic-messages",
  Google: "google-generative-ai",
  SakuraLLM: "sakura",
  AntigravityACP: "antigravity-acp",
};
// 识别旧版未启用的模板时，必须使用当时随包发布的地址。
const LEGACY_DEFAULT_URL: Readonly<Record<string, string>> = {
  "preset-google": "https://generativelanguage.googleapis.com",
  "preset-openai": "https://api.openai.com/v1",
  "preset-deepseek": "https://api.deepseek.com",
  "preset-anthropic": "https://api.anthropic.com",
  "preset-zhipu": "https://open.bigmodel.cn/api/paas/v4",
  "preset-aliyun": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "preset-moonshot": "https://api.moonshot.cn/v1",
  "preset-volcengine": "https://ark.cn-beijing.volces.com/api/v3",
  CUSTOM_ANTHROPIC: "https://api.anthropic.com",
  CUSTOM_GOOGLE: "https://generativelanguage.googleapis.com",
  CUSTOM_OPENAI: "https://api.openai.com/v1",
  CUSTOM_OPENAI_RESPONSES: "https://api.openai.com/v1",
};

/** 旧配置未保存供应商身份，只有迁移时才根据历史接入地址识别供应商。 */
function legacy_identity(
  record: JsonRecord,
  providers: ModelProviderCatalogReader,
): [ModelProviderId, ModelProtocol] {
  const id = String(record["id"] ?? "");
  const protocol = LEGACY_PROTOCOL[String(record["api_format"])] ?? "openai-completions";
  if (id === "preset-chatgpt" || record["auth_type"] === "oauth") return ["chatgpt", "siwc"];
  if (id === "preset-antigravity-acp" || protocol === "antigravity-acp")
    return ["antigravity", "antigravity-acp"];
  const url = URL.parse(String(record["api_url"] ?? ""));
  if (
    protocol === "google-generative-ai" &&
    /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/u.test(url?.hostname ?? "")
  )
    return ["google-vertex", "google-vertex"];
  let provider: string =
    id === "preset-moonshot" ? "moonshotai-cn" : id.startsWith("preset-") ? id.slice(7) : "custom";
  if (!providers.get(provider) || provider === "custom") {
    if (
      url?.origin === "https://api.mistral.ai" &&
      (record["api_format"] === "OpenAI" || record["api_format"] === "OpenAIResponses")
    ) {
      // 比较完整根地址，让旧代理路径、凭据和查询参数原样保留。
      const base_url = resolve_model_base_url(url.href, protocol);
      if (base_url === url.origin || base_url === url.origin + "/v1")
        return ["mistral", "mistral-conversations"];
    }
    if (url?.origin === LEGACY_DEFAULT_URL["preset-deepseek"]) provider = "deepseek";
    else if (url?.hostname === "opencode.ai")
      provider = url.pathname.startsWith("/inference/go/") ? "opencode-go" : "opencode";
    else provider = url?.origin === "https://openrouter.ai" ? "openrouter" : "custom";
  }
  return [provider, protocol];
}
/** 旧密钥展开后的首项保留原身份，四个用途均参与保留与重映射。 */
export function migrate_model_settings(
  records: readonly JsonRecord[],
  raw_selection: unknown,
  new_id: () => string,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
) {
  const selection = normalize_model_selection(raw_selection);
  const selected = Object.values(selection);
  const names = new Set(records.map((record) => String(record["name"] ?? "")));
  const remap = new Map<string, string>();
  const models = records.flatMap<ModelConfig>((record) => {
    const id = String(record["id"] ?? "");
    // 已保存供应商身份的配置由领域模型校正协议，只有旧配置需要推断身份。
    if (Object.hasOwn(record, "provider")) {
      return [Model.from_json(record, id, providers.resolve(record["provider"])).to_json()];
    }
    const [candidate, protocol] = legacy_identity(record, providers);
    const identified = providers.get(candidate);
    const rule =
      identified && supports_provider_protocol(identified, protocol)
        ? identified
        : providers.resolve("custom");
    const provider = rule.provider_id;
    const model = create_provider_model(rule, id, app_language, { ...record, protocol });
    if (provider === "mistral") model.api_url = rule.urls[protocol]!;
    if (rule.preset) {
      remap.set(id, provider);
      model.id = provider;
      if (provider !== "sakura") {
        model.api_url = rule.urls[protocol] ?? "";
        model.api_key = "";
        return [model];
      }
    }
    const keys = model.api_key
      .split(/\r?\n/u)
      .map((key) => key.trim())
      .filter((key) => key && key !== "no_key_required");
    if (provider === "sakura") return [{ ...model, api_key: keys[0] ?? "" }]; // 固定预设保留部署和首个有效密钥。
    const url = String(record["api_url"] ?? "")
      .trim()
      .replace(/\/+$/u, "");
    const default_url = LEGACY_DEFAULT_URL[id] ?? LEGACY_DEFAULT_URL[String(record["type"])];
    if (!keys.length && !selected.includes(id) && (!url || url === default_url)) return [];
    let suffix = 2;
    return [...new Set(keys.length ? keys : [""])].map((api_key, index) => {
      if (!index) return { ...model, api_key };
      let name: string;
      do {
        name = model.name + "_" + suffix++;
      } while (names.has(name));
      names.add(name);
      return { ...structuredClone(model), id: new_id(), name, api_key };
    });
  });
  for (const usage of Object.keys(selection) as (keyof ModelSelection)[]) {
    const id = selection[usage];
    if (id !== null && remap.has(id)) selection[usage] = remap.get(id)!;
  }
  return { models, selection };
}
