import { resolve_app_locale } from "../../domain/app-language";
import type { JsonRecord } from "../../domain/json";
import {
  Model,
  get_model_access,
  get_provider_rule,
  type ModelProviderId,
} from "../../domain/model";
import { create_text_resolver } from "../../shared/i18n";
import { get_provider_display_name } from "../../shared/model-page";

const DEFAULT_API_KEY = "no_key_required";

/** 新增与重置共用供应商默认值，调用方决定配置身份。 */
export function create_provider_model(
  provider: ModelProviderId,
  id: string,
  app_language: unknown,
  settings?: JsonRecord,
) {
  const rule = get_provider_rule(provider);
  const t = create_text_resolver(resolve_app_locale(app_language));
  return Model.from_json(
    {
      protocol: rule.default_protocol,
      name: get_provider_display_name(rule, t),
      model_id: rule.model_id,
      api_url: rule.urls[rule.default_protocol],
      api_key: get_model_access({ provider }) === "api_key" ? DEFAULT_API_KEY : "",
      thinking: { level: rule.default_thinking_level ?? "MEDIUM" },
      threshold: rule.threshold ?? { output_token_limit: 0 },
      ...settings,
      id,
      provider,
    },
    id,
  ).to_json();
}
