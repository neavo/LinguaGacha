import type { SearchModelConfig } from "../domain/search";
import type { ModelConfig, ModelSelection, ModelThinkingLevel } from "../domain/model";
import type { ModelAgentLimits } from "../domain/model-agent";
import type { ModelGroup, ProviderCatalogEntry } from "../domain/model-provider";
export type ModelProvidersResponse = { providers: readonly ProviderCatalogEntry[] };
export type ModelEntrySnapshot = ModelConfig & {
  group: ModelGroup;
  agent_limits: ModelAgentLimits;
  available_thinking_levels: ModelThinkingLevel[];
};

export type SearchModelEntrySnapshot = SearchModelConfig & {
  name: string;
  docs_url: string;
  icon: ProviderCatalogEntry["icon"];
};
export type ModelPageSnapshot = {
  search_models: SearchModelEntrySnapshot[];
  model_selection: ModelSelection;
  models: ModelEntrySnapshot[];
};

export type ModelPageSnapshotResponse = { snapshot: ModelPageSnapshot };

/** 所有连接测试都返回诊断结果，只有 LLM 请求附带 token 统计。 */
export type ConnectionTestResponse = {
  success: boolean;
  result_msg: string;
  response_time_ms: number;
  error_reason: string;
};

export type ModelTestResponse = ConnectionTestResponse & {
  input_tokens: number;
  reasoning_tokens: number;
  output_tokens: number;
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
