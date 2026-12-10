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

/** 内置供应商目录接口响应。 */
export type ModelProvidersResponse = { providers: readonly ProviderCatalogEntry[] };

/** 模型管理页使用的单模型快照，附带目录推导的容量与可用思考等级。 */
export type ProviderModelEntrySnapshot = ProviderModelConfig & {
  agent_limits: ModelAgentLimits;
  available_thinking_levels: ModelThinkingLevel[];
};

/** 模型管理页使用的供应商快照，附带模板分组、认证模式与旗下模型列表。 */
export type ProviderEntrySnapshot = Omit<ProviderConfig, "models"> & {
  group: ModelGroup;
  auth: ModelAuthMode;
  models: ProviderModelEntrySnapshot[];
};

/** 模型管理页使用的搜索供应商快照，合并配置密钥、可用态与内置元数据。 */
export type SearchModelEntrySnapshot = SearchModelConfig & {
  name: string;
  docs_url: string;
  icon: ProviderCatalogEntry["icon"];
  configured: boolean; // 是否已配置非占位符的有效搜索密钥
};

/** 模型管理页完整状态快照。 */
export type ModelPageSnapshot = {
  search_models: SearchModelEntrySnapshot[];
  model_selection: ModelSelection;
  providers: ProviderEntrySnapshot[];
};

/** 模型管理页快照接口统一包装响应。 */
export type ModelPageSnapshotResponse = { snapshot: ModelPageSnapshot };

/** 所有连接测试都返回诊断结果，只有 LLM 请求附带 token 统计。 */
export type ConnectionTestResponse = {
  success: boolean;
  result_msg: string;
  response_time_ms: number;
  error_reason: string;
};

/** LLM 连通测试响应，附加单次测试的 token 用量统计。 */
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
