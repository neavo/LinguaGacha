import type { JsonRecord } from "../domain/json";
import type { SearchModelConfig } from "../domain/search";
import type {
  ModelAuthMode,
  ModelGenerationConfig,
  ModelGroup,
  ModelProtocol,
  ModelSelection,
  ModelThinkingConfig,
  ModelThinkingLevel,
  ModelThresholdConfig,
  ProviderCatalogEntry,
  ProviderConfig,
  ProviderModelConfig,
} from "../domain/model";
import type { ModelAgentConfig, ModelAgentLimits } from "../domain/model-agent";

export type ModelProvidersResponse = { providers: readonly ProviderCatalogEntry[] };

export type ProviderModelEntrySnapshot = ProviderModelConfig & {
  agent_limits: ModelAgentLimits;
  available_thinking_levels: ModelThinkingLevel[];
};

export type ProviderEntrySnapshot = Omit<ProviderConfig, "models"> & {
  group: ModelGroup;
  auth: ModelAuthMode;
  models: ProviderModelEntrySnapshot[];
};

export type SearchModelEntrySnapshot = SearchModelConfig & {
  name: string;
  docs_url: string;
  icon: ProviderCatalogEntry["icon"];
};

export type ModelPageSnapshot = {
  search_models: SearchModelEntrySnapshot[];
  model_selection: ModelSelection;
  providers: ProviderEntrySnapshot[];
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

/** 供应商级局部补丁（仅允许连接与显示名字段）。 */
export type ProviderPatch = Partial<{
  name: string;
  protocol: ModelProtocol;
  api_url: string;
  api_key: string;
  extra_headers: JsonRecord;
  extra_headers_custom_enable: boolean;
}>;

/** 单模型级局部补丁（不含任何供应商连接字段）。 */
export type ProviderModelPatch = Partial<{
  model_id: string;
  agent: Partial<ModelAgentConfig>;
  request: Partial<ProviderModelConfig["request"]>;
  threshold: Partial<ModelThresholdConfig>;
  thinking: Partial<ModelThinkingConfig>;
  generation: Partial<ModelGenerationConfig>;
}>;
