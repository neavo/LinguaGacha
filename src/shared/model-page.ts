import type { ModelConfig, ModelThinkingLevel } from "../domain/model";
import type { ProviderRule } from "../domain/model-provider";
import type { TextResolver } from "./i18n";

/** 新建配置和供应商菜单共用本地化名称。 */
export function get_provider_display_name(rule: ProviderRule, t: TextResolver): string {
  return rule.name_key ? t(`model_page.providers.${rule.name_key}`) : rule.name;
}

export type ModelEntrySnapshot = ModelConfig & {
  available_thinking_levels: ModelThinkingLevel[];
};

export type ModelPageSnapshot = { models: ModelEntrySnapshot[] };

export type ModelPageSnapshotResponse = { snapshot: ModelPageSnapshot };

export type ModelCopyResponse = ModelPageSnapshotResponse & {
  copied_model_id: string;
};

export type ModelTestResponse = {
  result_msg: string;
  success: boolean;
  input_tokens: number;
  reasoning_tokens: number;
  output_tokens: number;
  response_time_ms: number;
  error_reason: string;
};

export type ModelPatch = Partial<{
  protocol: ModelConfig["protocol"];
  name: string;
  api_url: string;
  api_key: string;
  model_id: string;
  agent: Partial<ModelConfig["agent"]>;
  request: Partial<ModelConfig["request"]>;
  threshold: Partial<ModelConfig["threshold"]>;
  thinking: Partial<ModelConfig["thinking"]>;
  generation: Partial<ModelConfig["generation"]>;
}>;
