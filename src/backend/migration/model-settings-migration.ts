import { resolve_model_base_url, resolve_model_endpoint } from "../../domain/model-endpoint";
import {
  is_json_record,
  read_json_record,
  read_json_string,
  type JsonRecord,
} from "../../domain/json";
import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  LLM_SELECTION_TARGETS,
  NO_KEY_REQUIRED,
  NO_MODEL_REQUIRED,
  get_provider_display_name,
  is_dedicated_translation_model,
  normalize_model_selection,
  normalize_provider_config,
  normalize_provider_model_config,
  read_model_connection,
  supports_provider_protocol,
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
  "preset-sakura": "http://127.0.0.1:8080",
  CUSTOM_ANTHROPIC: "https://api.anthropic.com",
  CUSTOM_GOOGLE: "https://generativelanguage.googleapis.com",
  CUSTOM_OPENAI: "https://api.openai.com/v1",
  CUSTOM_OPENAI_RESPONSES: "https://api.openai.com/v1",
};

/** 归一化后的旧版单条迁移记录，供预设去重、密钥拆分与多合一合并共用。 */
type LegacyEntry = {
  rule: ProviderRule;
  name: string; // 原始裁剪后的显示名；空串表示未显式命名，由最终供应商回落本地化默认名
  protocol: ModelProtocol;
  api_url: string;
  api_key: string;
  model: ProviderModelConfig;
  extra_keys: string[];
};

/** 同一规范连接下的用户供应商合并槽位，直接原地更新最终配置对象。 */
type UserProviderSlot = {
  provider: ProviderConfig; // 已挂入结果列表的供应商对象
  names: string[]; // 去重后的非空名称片段，按首次出现顺序以 ` + ` 拼接
  model_ids: Set<string>; // 守卫同供应商内 `model_id` 唯一不变量
};

/** 旧版以换行分隔轮询密钥；首个有效密钥沿用原模型身份。 */
function legacy_keys(value: unknown) {
  const keys = read_json_string(value)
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
      !is_dedicated_translation_model({ provider: entry.provider_id }) &&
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

/** 直接按两层模型契约归一化单条旧记录，避免借道扁平快照污染空名称。 */
function build_legacy_entry(
  rule: ProviderRule,
  record: JsonRecord,
  id: string,
  apply_rule_defaults: boolean,
  extra_keys: string[] = [],
): LegacyEntry {
  // 兼容已上线旧版 chatgpt 预设落盘的 `protocol: "siwc"`，统一迁为 `openai-responses`。
  const effective_record =
    record["protocol"] === "siwc" ? { ...record, protocol: "openai-responses" } : record;
  const connection = read_model_connection(effective_record, rule);
  const model_payload: JsonRecord = apply_rule_defaults
    ? { thinking: rule.thinking, threshold: rule.threshold, ...effective_record, id }
    : { ...effective_record, id };
  const fallback_model_id = apply_rule_defaults
    ? rule.model_id || NO_MODEL_REQUIRED
    : NO_MODEL_REQUIRED;
  const model = normalize_provider_model_config(
    model_payload,
    connection.protocol,
    id,
    fallback_model_id,
  );
  const raw_name =
    typeof effective_record["name"] === "string" ? effective_record["name"].trim() : "";
  return {
    rule,
    name: rule.group === "llm_preset" ? "" : raw_name,
    protocol: connection.protocol,
    api_url: connection.api_url,
    api_key: connection.api_key,
    model,
    extra_keys,
  };
}

/** 已有供应商身份的配置只做归一化。极老配置先识别固定预设，再按请求目的地匹配供应商。 */
function migrate_legacy_record(
  record: JsonRecord,
  id: string,
  selected: boolean,
  providers: ModelProviderCatalogReader,
): LegacyEntry | undefined {
  if (Object.hasOwn(record, "provider")) {
    return build_legacy_entry(providers.resolve(record["provider"]), record, id, false);
  }
  const format = read_json_string(record["api_format"]);
  if (id === "preset-chatgpt" || record["auth_type"] === "oauth") {
    const fixed = providers.get("chatgpt");
    if (fixed?.group === "llm_preset") {
      // 固定账号预设使用目录名称与连接。
      const {
        name: _name,
        protocol: _protocol,
        api_url: _api_url,
        api_key: _api_key,
        ...settings
      } = record;
      return build_legacy_entry(fixed, settings, fixed.provider_id, true);
    }
  }
  const keys = legacy_keys(record["api_key"]);
  const api_url = read_json_string(record["api_url"]);
  const url = api_url.trim().replace(/\/+$/u, "");
  const default_url =
    LEGACY_DEFAULT_URL[id] ?? LEGACY_DEFAULT_URL[read_json_string(record["type"])];
  const request = read_json_record(record["request"]);
  // 无有效密钥、未启用自定义请求扩展且地址仍为默认值的旧记录视为未启用模板。
  const is_template =
    !keys.length &&
    request["extra_headers_custom_enable"] !== true &&
    request["extra_body_custom_enable"] !== true &&
    (!url || url === default_url);
  if (is_template && !selected) return;

  if (id === "preset-sakura" || format === "SakuraLLM") {
    const sakura = providers.get("sakura");
    if (sakura) {
      const { protocol: _protocol, ...settings } = record;
      settings["api_url"] = api_url.trim() || sakura.urls[sakura.protocol] || "";
      settings["api_key"] = keys[0] ?? sakura.api_key;
      return build_legacy_entry(sakura, settings, id, true, keys.slice(1));
    }
  }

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
  return build_legacy_entry(
    rule,
    {
      ...record,
      protocol: official?.protocol ?? protocol,
      api_url: official?.api_url ?? api_url,
      api_key: keys[0] ?? rule.api_key,
    },
    id,
    true,
    keys.slice(1),
  );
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

/**
 * 将旧版扁平条目映射为两层供应商结构：
 * - 固定预设保持单例并分配新模型 UUID；
 * - 用户条目按规范连接（URL + Key + 协议）多合一，同名去重后按 `A + B` 命名，
 *   遇同供应商 `model_id` 冲突时无损分槽以守住唯一性不变量。
 */
function map_legacy_entries_to_providers(
  entries: readonly LegacyEntry[],
  selection: ModelSelection,
  new_id: () => string,
  locale: string,
): { providers: ProviderConfig[]; selection: ModelSelection } {
  const result: ProviderConfig[] = []; // 按各组首条记录的出现顺序输出
  const slots_by_connection = new Map<string, UserProviderSlot[]>(); // 规范连接键 -> 同连接下的无冲突槽位列表
  for (const entry of entries) {
    if (entry.rule.group === "llm_preset") {
      const model_entry_id = new_id();
      // 前置去重已将命中该预设的用途统一指向 `rule.provider_id`，此处替换为新模型 UUID。
      for (const usage of LLM_SELECTION_TARGETS) {
        if (selection[usage] === entry.rule.provider_id) {
          selection[usage] = model_entry_id;
        }
      }
      result.push({
        id: entry.rule.provider_id,
        provider: entry.rule.provider_id,
        name: get_provider_display_name(entry.rule, locale),
        protocol: entry.protocol,
        api_url: entry.api_url,
        api_key: entry.api_key,
        models: [{ ...entry.model, id: model_entry_id }],
      });
      continue;
    }

    const endpoint = resolve_model_endpoint(entry.api_url, entry.protocol, "", entry.rule.auth);
    const dedicated_scope = is_dedicated_translation_model({ provider: entry.rule.provider_id })
      ? entry.rule.provider_id
      : "";
    const connection_key = JSON.stringify([
      endpoint.base_url,
      entry.api_key,
      entry.protocol,
      dedicated_scope,
    ]); // 等价端点 + 密钥 + 协议决定是否合并，专用翻译模型不与通用模型混并
    const model: ProviderModelConfig = {
      ...entry.model,
      id: entry.model.id.trim() || new_id(),
    };
    const slots = slots_by_connection.get(connection_key);
    const target = slots?.find((slot) => !slot.model_ids.has(model.model_id));
    if (target) {
      target.provider.models.push(model);
      target.model_ids.add(model.model_id);
      // 同连接跨模板合并时，优先从兜底 `custom` 升级为具名内置模板。
      if (
        target.provider.provider === DEFAULT_CUSTOM_PROVIDER_ID &&
        entry.rule.provider_id !== DEFAULT_CUSTOM_PROVIDER_ID
      ) {
        target.provider.provider = entry.rule.provider_id;
        if (!target.names.length) {
          target.provider.name = get_provider_display_name(entry.rule, locale);
        }
      }
      if (entry.name && !target.names.includes(entry.name)) {
        target.names.push(entry.name);
        target.provider.name = target.names.join(" + ");
      }
      continue;
    }

    const provider: ProviderConfig = {
      id: new_id(),
      provider: entry.rule.provider_id,
      name: entry.name || get_provider_display_name(entry.rule, locale),
      protocol: entry.protocol,
      api_url: entry.api_url,
      api_key: entry.api_key,
      models: [model],
    };
    const slot: UserProviderSlot = {
      provider,
      names: entry.name ? [entry.name] : [],
      model_ids: new Set([model.model_id]),
    };
    if (slots) slots.push(slot);
    else slots_by_connection.set(connection_key, [slot]);
    result.push(provider);
  }
  return { providers: result, selection };
}

/**
 * 统一迁移并归一化模型供应商设置：
 * 1. 已落盘 `providers` 数组直接按两层 Schema 归一化（幂等）；
 * 2. 否则将旧版扁平 `models`（含极老格式）迁移为两层结构，并将同连接用户项多合一合并。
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

  const locale = resolve_app_locale(app_language);
  const records = Array.isArray(raw_legacy_models) ? raw_legacy_models.filter(is_json_record) : [];
  const updated = { ...selection }; // 优先级始终读取迁移前的用途选择。
  const entries: LegacyEntry[] = [];
  const presets = new Map<string, { slot: number; priority: number }>(); // 固定预设去重并保留最高优先级槽位
  for (const record of records) {
    const id = typeof record["id"] === "string" ? record["id"].trim() : "";
    const selected = LLM_SELECTION_TARGETS.filter((usage) => id !== "" && selection[usage] === id);
    const entry = migrate_legacy_record(record, id, selected.length > 0, providers);
    if (!entry) continue;
    if (entry.rule.group === "llm_preset") {
      const preset_id = entry.rule.provider_id;
      for (const usage of selected) updated[usage] = preset_id;
      // 优先级：主用途(3) > 子用途(2) > 原装预设(1) > 其余副本(0)；同级保留首条及原位置。
      const priority = selected.includes("agent")
        ? 3
        : selected.length
          ? 2
          : Number(id === "preset-" + preset_id || id === preset_id);
      const previous = presets.get(preset_id);
      if (previous && previous.priority >= priority) continue;
      const slot = previous?.slot ?? entries.length;
      presets.set(preset_id, { slot, priority });
      entries[slot] = entry;
    } else {
      entries.push(entry);
    }
  }
  const entry_label = (entry: LegacyEntry) =>
    entry.name || get_provider_display_name(entry.rule, locale); // 拆分多行密钥时用作基础名
  const used_names = new Set(entries.map(entry_label)); // 后面的模型名也须为原配置保留
  const expanded = entries.flatMap((entry) => {
    const base_name = entry_label(entry);
    return [
      entry,
      ...entry.extra_keys.map((api_key) => ({
        ...entry,
        name: split_name(base_name, api_key, used_names),
        api_key,
        model: { ...structuredClone(entry.model), id: new_id() },
        extra_keys: [],
      })),
    ];
  });
  return map_legacy_entries_to_providers(expanded, updated, new_id, locale);
}
