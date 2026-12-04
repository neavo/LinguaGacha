import { resolve_model_base_url } from "../../domain/model-endpoint";
import { is_json_record, read_json_record, type JsonRecord } from "../../domain/json";
import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  LLM_SELECTION_TARGETS,
  NO_KEY_REQUIRED,
  NO_MODEL_REQUIRED,
  get_provider_display_name,
  normalize_model_config,
  normalize_model_selection,
  normalize_provider_config,
  supports_provider_protocol,
  type ModelConfig,
  type ModelProtocol,
  type ModelSelection,
  type ProviderConfig,
  type ProviderModelConfig,
  type ProviderRule,
} from "../../domain/model";
import { resolve_app_locale } from "../../domain/app-language";
import type { ModelProviderCatalogReader } from "../llm/model-capability";

// 映射极老配置中的 `api_format` 字段到当前传输协议。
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
      entry.group === "llm_user" &&
      entry.provider_id !== DEFAULT_CUSTOM_PROVIDER_ID &&
      url !== undefined &&
      resolve_model_base_url(url, protocol) === base
    );
  });
  if (!rule) {
    const url = URL.parse(base);
    // 兼容历史域名特例：Vertex 区域端点、Mistral 旧 OpenAI 入口、DeepSeek `/v1` 与 OpenCode `/zen`。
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

/** 基于模板生成一条扁平旧记录，供极老格式归一化阶段共用。 */
function create_legacy_flat_model(
  rule: ProviderRule,
  id: string,
  app_language: unknown,
  settings?: JsonRecord,
): ModelConfig {
  return normalize_model_config(
    {
      protocol: rule.protocol,
      name: get_provider_display_name(rule, resolve_app_locale(app_language)),
      model_id: rule.model_id,
      api_url: rule.urls[rule.protocol],
      api_key: rule.api_key,
      thinking: rule.thinking,
      threshold: rule.threshold,
      ...settings,
      id,
      provider: rule.provider_id,
    },
    id,
    rule,
  );
}

/** 已有供应商身份的配置只做归一化。极老配置先识别固定预设，再按请求目的地匹配供应商。 */
function migrate_legacy_record(
  record: JsonRecord,
  id: string,
  selected: boolean,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
) {
  if (Object.hasOwn(record, "provider")) {
    // 兼容已上线旧版 chatgpt 预设落盘的 `protocol: "siwc"`，统一迁为 `openai-responses`。
    const normalized_record =
      record["protocol"] === "siwc" ? { ...record, protocol: "openai-responses" } : record;
    return {
      model: normalize_model_config(
        normalized_record,
        id,
        providers.resolve(normalized_record["provider"]),
      ),
    };
  }
  const format = String(record["api_format"]);
  const fixed =
    id === "preset-chatgpt" || record["auth_type"] === "oauth"
      ? providers.get("chatgpt")
      : id === "preset-sakura" || format === "SakuraLLM"
        ? providers.get("sakura")
        : undefined;
  if (fixed?.group === "llm_preset") {
    // 固定预设使用目录名称与连接。仅 Sakura 继承用户的部署地址和首个有效密钥。
    const { name: _name, protocol: _protocol, api_url, api_key, ...settings } = record;
    if (fixed.provider_id === "sakura") {
      settings["api_url"] = api_url ?? fixed.urls[fixed.protocol] ?? "";
      settings["api_key"] = legacy_keys(api_key)[0] ?? fixed.api_key;
    }
    return { model: create_legacy_flat_model(fixed, fixed.provider_id, app_language, settings) };
  }
  const keys = legacy_keys(record["api_key"]);
  const api_url = String(record["api_url"] ?? "");
  const url = api_url.trim().replace(/\/+$/u, "");
  const default_url = LEGACY_DEFAULT_URL[id] ?? LEGACY_DEFAULT_URL[String(record["type"])];
  const request = read_json_record(record["request"]);
  // 无有效密钥、未启用自定义请求扩展且地址仍为默认值的旧记录视为未启用模板。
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
    (preset?.group === "llm_user" && supports_provider_protocol(preset, protocol)
      ? preset
      : providers.resolve(DEFAULT_CUSTOM_PROVIDER_ID));
  const model = create_legacy_flat_model(rule, id, app_language, {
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

/** 将扁平旧配置集合 1:1 映射为两层供应商结构（不做启发式合并）。 */
function map_legacy_models_to_providers(
  models: readonly ModelConfig[],
  selection: ModelSelection,
  new_id: () => string,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
): { providers: ProviderConfig[]; selection: ModelSelection } {
  const locale = resolve_app_locale(app_language);
  const result: ProviderConfig[] = [];
  for (const flat of models) {
    const rule = providers.resolve(flat.provider);
    const is_preset = rule.group === "llm_preset";
    const provider_id = is_preset ? rule.provider_id : new_id();
    const model_entry_id = is_preset ? new_id() : flat.id.trim() || new_id();
    if (is_preset) {
      // 预设旧记录的 selection 引用模板 ID，迁移为新生成的模型 UUID。
      for (const usage of LLM_SELECTION_TARGETS) {
        if (selection[usage] === flat.id || selection[usage] === rule.provider_id) {
          selection[usage] = model_entry_id;
        }
      }
    }
    const allow_extra_request = rule.auth !== "agyacp"; // ACP 协议不支持自定义请求头与请求体
    const model: ProviderModelConfig = {
      id: model_entry_id,
      model_id: flat.model_id.trim() || NO_MODEL_REQUIRED,
      agent: flat.agent,
      request: {
        speed_level: flat.request.speed_level,
        extra_headers: allow_extra_request ? flat.request.extra_headers : {},
        extra_headers_custom_enable:
          allow_extra_request && flat.request.extra_headers_custom_enable,
        extra_body: allow_extra_request ? flat.request.extra_body : {},
        extra_body_custom_enable: allow_extra_request && flat.request.extra_body_custom_enable,
      },
      threshold: flat.threshold,
      thinking: flat.thinking,
      generation: flat.generation,
    };
    const default_name = get_provider_display_name(rule, locale);
    const protocol = supports_provider_protocol(rule, flat.protocol)
      ? flat.protocol
      : rule.protocol;
    result.push({
      id: provider_id,
      provider: rule.provider_id,
      name: is_preset ? default_name : flat.name.trim() || default_name,
      protocol,
      api_url: rule.auth === "key" ? flat.api_url : "",
      api_key: rule.auth === "key" ? flat.api_key.trim() || rule.api_key : "",
      models: [model],
    });
  }
  return { providers: result, selection };
}

/**
 * 统一迁移并归一化模型供应商设置：
 * 1. 已落盘 `providers` 数组直接按两层 Schema 归一化（幂等）；
 * 2. 否则将旧版扁平 `models`（含极老格式）做确定性 1:1 迁移。
 */
export function migrate_model_settings(
  raw_providers: unknown,
  raw_legacy_models: unknown,
  raw_selection: unknown,
  new_id: () => string,
  app_language: unknown,
  providers: ModelProviderCatalogReader,
): { providers: ProviderConfig[]; selection: ModelSelection } {
  const selection = normalize_model_selection(raw_selection);
  if (Array.isArray(raw_providers)) {
    const normalized: ProviderConfig[] = [];
    const seen_presets = new Set<string>(); // 预设供应商按固定模板 ID 去重，仅保留首条
    for (const item of raw_providers) {
      if (!is_json_record(item)) continue;
      const rule = providers.resolve(item["provider"]);
      const provider = normalize_provider_config(item, rule, new_id, app_language);
      if (rule.group === "llm_preset") {
        if (seen_presets.has(provider.id)) continue;
        seen_presets.add(provider.id);
      }
      normalized.push(provider);
    }
    return { providers: normalized, selection };
  }

  const records = Array.isArray(raw_legacy_models) ? raw_legacy_models.filter(is_json_record) : [];
  const updated = { ...selection }; // 优先级始终读取迁移前的用途选择。
  const entries: { model: ModelConfig; extra_keys?: string[] }[] = [];
  const presets = new Map<string, { slot: number; priority: number }>(); // 固定预设去重并保留最高优先级槽位
  for (const record of records) {
    const id = String(record["id"] ?? "");
    const selected = LLM_SELECTION_TARGETS.filter((usage) => id !== "" && selection[usage] === id);
    const entry = migrate_legacy_record(record, id, selected.length > 0, app_language, providers);
    if (!entry) continue;
    const { model } = entry;
    if (model.id === model.provider && providers.get(model.provider)?.group === "llm_preset") {
      for (const usage of selected) updated[usage] = model.id;
      // 优先级：主用途(3) > 子用途(2) > 原装预设(1) > 其余副本(0)；同级保留首条及原位置。
      const priority = selected.includes("agent")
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
  const flat_models = entries.flatMap(({ model, extra_keys = [] }) => [
    model,
    ...extra_keys.map((api_key) => ({
      ...structuredClone(model),
      id: new_id(),
      name: split_name(model.name, api_key, names),
      api_key,
    })),
  ]);
  return map_legacy_models_to_providers(flat_models, updated, new_id, app_language, providers);
}
