import { resolve_app_locale } from "../../domain/app-language";
import type { JsonRecord } from "../../domain/json";
import {
  Model,
  get_model_access,
  get_provider_display_name,
  type ProviderRule,
} from "../../domain/model";

const DEFAULT_API_KEY = "no_key_required";

/** 新增与重置共用供应商默认值，调用方决定配置身份。 */
export function create_provider_model(
  rule: ProviderRule,
  id: string,
  app_language: unknown,
  settings?: JsonRecord,
) {
  return Model.from_json(
    {
      protocol: rule.default_protocol,
      name: get_provider_display_name(rule, resolve_app_locale(app_language)),
      model_id: rule.model_id,
      api_url: rule.urls[rule.default_protocol],
      api_key:
        get_model_access({ provider: rule.provider_id }) === "api_key" ? DEFAULT_API_KEY : "",
      thinking: { level: rule.default_thinking_level ?? "MEDIUM" },
      threshold: rule.threshold ?? { output_token_limit: 0 },
      ...settings,
      id,
      provider: rule.provider_id,
    },
    id,
    rule,
  ).to_json();
}
