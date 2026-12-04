import { resolve_app_locale } from "../../domain/app-language";
import { is_json_record, read_json_record, type JsonRecord } from "../../domain/json";
import {
  NO_MODEL_REQUIRED,
  build_runtime_model_config,
  create_provider_model_entry,
  get_provider_display_name,
  normalize_model_selection,
  normalize_provider_model_config,
  read_model_connection,
  type LlmSelectionTarget,
  type ModelConfig,
  type ProviderConfig,
  type ProviderRule,
} from "../../domain/model";
import type { ModelProviderCatalogReader } from "../llm/model-capability";

/** 按需定位到的原始供应商与单模型候选对。 */
type MatchedProviderModel = {
  raw_provider: Readonly<JsonRecord>;
  raw_model: Readonly<JsonRecord> | null; // null 表示供应商下模型数组异常为空，需按模板补齐
  rule: ProviderRule;
};

/** 只读访问设置中的供应商记录，过滤非对象项。 */
export function read_config_provider_records(config: JsonRecord): readonly Readonly<JsonRecord>[] {
  const raw_providers = config["providers"];
  if (!Array.isArray(raw_providers)) {
    return [];
  }
  return raw_providers.filter(is_json_record);
}

/** 仅对最终命中的单条 `(供应商, 模型)` 归一化并构造执行快照，避免全量深拷贝。 */
function materialize_runtime_model(
  matched: MatchedProviderModel,
  app_language: unknown,
): ModelConfig {
  const { raw_provider, raw_model, rule } = matched;
  const connection = read_model_connection(raw_provider, rule);
  const raw_id = typeof raw_provider["id"] === "string" ? raw_provider["id"].trim() : "";
  const raw_name = typeof raw_provider["name"] === "string" ? raw_provider["name"].trim() : "";
  const default_name = get_provider_display_name(rule, resolve_app_locale(app_language));
  const provider: Omit<ProviderConfig, "models"> = {
    id: rule.group === "llm_preset" ? rule.provider_id : raw_id,
    provider: rule.provider_id,
    name: rule.group === "llm_preset" ? default_name : raw_name || default_name,
    protocol: connection.protocol,
    api_url: connection.api_url,
    api_key: connection.api_key,
    extra_headers:
      rule.auth !== "antigravity_acp" ? read_json_record(raw_provider["extra_headers"]) : {},
    extra_headers_custom_enable:
      rule.auth !== "antigravity_acp" && Boolean(raw_provider["extra_headers_custom_enable"]),
  };
  const model =
    raw_model !== null
      ? normalize_provider_model_config(
          raw_model,
          connection.protocol,
          "",
          rule.model_id || NO_MODEL_REQUIRED,
        )
      : create_provider_model_entry(rule, "", undefined, undefined, connection.protocol);
  return build_runtime_model_config(provider, model, rule);
}

/** 提取原始模型记录中裁剪后的非空 ID。 */
function read_raw_model_id(raw_model: Readonly<JsonRecord>): string {
  return typeof raw_model["id"] === "string" ? raw_model["id"].trim() : "";
}

/** 按模型配置 UUID 精确查找并构造不可变执行快照，未命中返回 null。 */
export function find_runtime_model_by_id(
  config: JsonRecord,
  model_entry_id: string,
  providers: ModelProviderCatalogReader,
): ModelConfig | null {
  const target_id = model_entry_id.trim();
  if (!target_id) return null;
  for (const raw_provider of read_config_provider_records(config)) {
    const raw_models = Array.isArray(raw_provider["models"])
      ? raw_provider["models"].filter(is_json_record)
      : [];
    for (const raw_model of raw_models) {
      if (read_raw_model_id(raw_model) === target_id) {
        return materialize_runtime_model(
          { raw_provider, raw_model, rule: providers.resolve(raw_provider["provider"]) },
          config["app_language"],
        );
      }
    }
  }
  return null;
}

/**
 * 按模型用途解析执行快照；可跟随用途未指定或失效时跟随主控模型，主控失效时回退首项。
 */
export function resolve_model_for_usage(
  config: JsonRecord,
  usage: LlmSelectionTarget,
  providers: ModelProviderCatalogReader,
): ModelConfig | null {
  const selection = normalize_model_selection(config["model_selection"]);
  const usage_id = usage === "agent" ? "" : (selection[usage] ?? "");
  const agent_id = selection.agent;
  let usage_hit: MatchedProviderModel | undefined; // 目标子用途直接命中
  let agent_hit: MatchedProviderModel | undefined; // 主控用途回退命中
  let first_hit: MatchedProviderModel | undefined; // 配置顺序首个可用模型兜底

  for (const raw_provider of read_config_provider_records(config)) {
    const rule = providers.resolve(raw_provider["provider"]);
    const raw_models = Array.isArray(raw_provider["models"])
      ? raw_provider["models"].filter(is_json_record)
      : [];
    if (raw_models.length === 0) {
      first_hit ??= { raw_provider, raw_model: null, rule };
      continue;
    }
    for (const raw_model of raw_models) {
      const id = read_raw_model_id(raw_model);
      const candidate: MatchedProviderModel = { raw_provider, raw_model, rule };
      first_hit ??= candidate;
      if (usage_id !== "" && id === usage_id) {
        usage_hit ??= candidate;
      }
      if (agent_id !== "" && id === agent_id) {
        agent_hit ??= candidate;
      }
      // 命中最高优先级目标后立即提前终止扫描。
      if (usage === "agent" ? agent_hit !== undefined : usage_hit !== undefined) {
        return materialize_runtime_model(
          usage === "agent" ? agent_hit! : usage_hit!,
          config["app_language"],
        );
      }
    }
  }

  const resolved =
    usage === "agent" ? (agent_hit ?? first_hit) : (usage_hit ?? agent_hit ?? first_hit);
  return resolved === undefined
    ? null
    : materialize_runtime_model(resolved, config["app_language"]);
}
