import { resolve_model_base_url } from "../../domain/model-endpoint";
import { read_json_record, type JsonRecord } from "../../domain/json";
import {
  create_provider_model,
  AGENT_FUNCTION_USAGES,
  DEFAULT_CUSTOM_PROVIDER_ID,
  MODEL_USAGES,
  normalize_model_config,
  NO_KEY_REQUIRED,
  normalize_model_selection,
  type ModelConfig,
  supports_provider_protocol,
  type ModelProtocol,
} from "../../domain/model";
import type { ModelProviderCatalogReader } from "../llm/model-capability";

const LEGACY_PROTOCOL: Readonly<Record<string, ModelProtocol>> = {
  OpenAI: "openai-completions",
  OpenAIResponses: "openai-responses",
  Anthropic: "anthropic-messages",
  Google: "google-generative-ai",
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
  "preset-siliconflow": "https://api.siliconflow.cn/v1",
  CUSTOM_ANTHROPIC: "https://api.anthropic.com",
  CUSTOM_GOOGLE: "https://generativelanguage.googleapis.com",
  CUSTOM_OPENAI: "https://api.openai.com/v1",
  CUSTOM_OPENAI_RESPONSES: "https://api.openai.com/v1",
};

/** 旧版以换行分隔轮询密钥；首个有效密钥沿用原模型身份。 */
function legacy_keys(value: unknown) {
  const keys = String(value ?? "")
    .split(/\r?\n/u)
    .map((key) => key.trim());
  return [...new Set(keys.filter((key) => key && key !== NO_KEY_REQUIRED))];
}

/** 官方端点跟随目录切换协议，Vertex 部署的区域和项目路径必须原样保留。 */
function official_connection(
  api_url: string,
  format: string,
  protocol: ModelProtocol,
  providers: ModelProviderCatalogReader,
) {
  const base = resolve_model_base_url(api_url, protocol);
  let rule = providers.list().find((entry) => {
    const url = entry.urls[protocol];
    return (
      !entry.preset &&
      entry.provider_id !== DEFAULT_CUSTOM_PROVIDER_ID &&
      url !== undefined &&
      resolve_model_base_url(url, protocol) === base
    );
  });
  if (!rule) {
    const url = URL.parse(base);
    if (
      protocol === "google-generative-ai" &&
      url &&
      /^https?:$/u.test(url.protocol) &&
      /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/u.test(url.hostname)
    ) {
      return {
        rule: providers.resolve("google-vertex"),
        protocol: "google-vertex" as const,
        api_url,
      };
    }
    if (
      (format === "OpenAI" || format === "OpenAIResponses") &&
      (base === "https://api.mistral.ai" || base === "https://api.mistral.ai/v1")
    ) {
      rule = providers.get("mistral");
      protocol = "mistral-conversations";
    } else if (
      (protocol === "openai-completions" || protocol === "openai-responses") &&
      base === "https://api.deepseek.com/v1"
    ) {
      rule = providers.get("deepseek");
    } else {
      const zen = /^https:\/\/opencode\.ai\/zen(\/go)?(?:\/v1(?:beta)?)?$/iu.exec(url?.href ?? "");
      if (zen) rule = providers.get(zen[1] ? "opencode-go" : "opencode");
    }
  }
  const url = rule?.urls[protocol];
  if (rule && url !== undefined) return { rule, protocol, api_url: url };
}

/** 已有供应商身份的配置只做归一化。旧配置先识别固定预设，再按请求目的地匹配供应商。 */
function migrate_record(
  record: JsonRecord,
  id: string,
  selected: boolean,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
) {
  if (Object.hasOwn(record, "provider")) {
    return { model: normalize_model_config(record, id, providers.resolve(record["provider"])) };
  }
  const format = String(record["api_format"]);
  const fixed =
    id === "preset-chatgpt" || record["auth_type"] === "oauth"
      ? providers.get("chatgpt")
      : id === "preset-sakura" || format === "SakuraLLM"
        ? providers.get("sakura")
        : undefined;
  if (fixed?.preset) {
    // 固定预设使用目录名称与连接。仅 Sakura 继承用户的部署地址和首个有效密钥。
    const { name: _name, protocol: _protocol, api_url, api_key, ...settings } = record;
    if (fixed.provider_id === "sakura") {
      settings["api_url"] = api_url ?? fixed.urls[fixed.protocol] ?? "";
      settings["api_key"] = legacy_keys(api_key)[0] ?? fixed.api_key;
    }
    return { model: create_provider_model(fixed, fixed.provider_id, app_language, settings) };
  }
  const keys = legacy_keys(record["api_key"]);
  const api_url = String(record["api_url"] ?? "");
  const url = api_url.trim().replace(/\/+$/u, "");
  const default_url = LEGACY_DEFAULT_URL[id] ?? LEGACY_DEFAULT_URL[String(record["type"])];
  const request = read_json_record(record["request"]);
  const is_template =
    !keys.length &&
    request["extra_headers_custom_enable"] !== true &&
    request["extra_body_custom_enable"] !== true &&
    (!url || url === default_url);
  if (is_template && !selected) return;

  const protocol = LEGACY_PROTOCOL[format] ?? "openai-completions";
  const is_legacy_preset = id.startsWith("preset-");
  const preset = is_legacy_preset
    ? providers.get(id === "preset-moonshot" ? "moonshotai-cn" : id.slice(7))
    : undefined;
  // 启用的旧配置按实际目的地迁移；选中的空模板保留原身份。
  const official =
    !is_template || (is_legacy_preset && url)
      ? official_connection(api_url, format, protocol, providers)
      : undefined;
  // 改为自建代理的旧预设仍沿用原供应商的请求策略。
  const rule =
    official?.rule ??
    (preset && !preset.preset && supports_provider_protocol(preset, protocol)
      ? preset
      : providers.resolve(DEFAULT_CUSTOM_PROVIDER_ID));
  const model = create_provider_model(rule, id, app_language, {
    ...record,
    protocol: official?.protocol ?? protocol,
    api_url: official?.api_url ?? api_url,
    api_key: keys[0] ?? rule.api_key,
  });
  return { model, extra_keys: keys.slice(1) };
}

/** 其他密钥以末四位区分；撞名时追加序号。 */
function split_name(name: string, key: string, used: Set<string>) {
  const base = `${name}_${key.slice(-4)}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

/** 合并旧账户和部署并重映射四个用途，再用保留的模型名称分配密钥副本。 */
export function migrate_model_settings(
  records: readonly JsonRecord[],
  raw_selection: unknown,
  new_id: () => string,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
) {
  const selection = normalize_model_selection(raw_selection);
  const usages = [...MODEL_USAGES, ...AGENT_FUNCTION_USAGES];
  const updated = { ...selection }; // 优先级始终读取迁移前的用途选择。
  const entries: { model: ModelConfig; extra_keys?: string[] }[] = [];
  const presets = new Map<string, { slot: number; priority: number }>();
  for (const record of records) {
    const id = String(record["id"] ?? "");
    const selected = usages.filter((usage) => id !== "" && selection[usage] === id);
    const entry = migrate_record(record, id, selected.length > 0, app_language, providers);
    if (!entry) continue;
    const { model } = entry;
    if (model.id === model.provider && providers.get(model.provider)?.preset) {
      for (const usage of selected) updated[usage] = model.id;
      // 主用途优先于子用途，其次为原装预设；同级保留首条及其原有位置。
      const priority = selected.some((usage) => usage === "translation" || usage === "agent")
        ? 3
        : selected.length
          ? 2
          : Number(id === "preset-" + model.provider || id === model.id);
      const previous = presets.get(model.id);
      if (previous && previous.priority >= priority) continue;
      const slot = previous?.slot ?? entries.length;
      presets.set(model.id, { slot, priority });
      entries[slot] = entry;
    } else {
      entries.push(entry);
    }
  }
  const names = new Set(entries.map(({ model }) => model.name)); // 后面的模型名也须为原配置保留。
  const models = entries.flatMap(({ model, extra_keys = [] }) => [
    model,
    ...extra_keys.map((api_key) => ({
      ...structuredClone(model),
      id: new_id(),
      name: split_name(model.name, api_key, names),
      api_key,
    })),
  ]);
  return { models, selection: updated };
}
