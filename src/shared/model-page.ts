import type { ModelConfig, ModelThinkingLevel } from "../domain/model";
import type { ModelGroup, ProviderCatalogEntry } from "../domain/model-provider";
export type ModelProvidersResponse = { providers: readonly ProviderCatalogEntry[] };
export type ModelEntrySnapshot = ModelConfig & {
  group: ModelGroup;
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
