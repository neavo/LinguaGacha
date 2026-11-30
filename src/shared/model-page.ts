import type { ModelConfig, ModelThinkingLevel } from "../domain/model";

export type ModelEntrySnapshot = ModelConfig & {
  can_reset: boolean; // 由当前内置目录决定
  available_thinking_levels: ModelThinkingLevel[];
};

export type ModelPageSnapshot = { models: ModelEntrySnapshot[] };

export type ModelPageSnapshotResponse = { snapshot: ModelPageSnapshot };

export type ModelCopyResponse = ModelPageSnapshotResponse & {
  copied_model_id: string;
};

export type ModelTestKeyResult = {
  masked_key: string;
  success: boolean;
  input_tokens: number;
  reasoning_tokens: number;
  output_tokens: number;
  response_time_ms: number;
  error_reason: string;
};

export type ModelTestResponse = {
  success: boolean;
  result_msg: string;
  total_count: number;
  success_count: number;
  failure_count: number;
  total_response_time_ms: number;
  key_results: ModelTestKeyResult[];
};

export type ModelPatch = Partial<{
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
