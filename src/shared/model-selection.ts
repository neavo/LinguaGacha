import type { SearchModelEntrySnapshot } from "./model-page";
import type { SearchProviderId } from "../domain/search";
import type {
  AgentFunctionUsage,
  LlmSelectionTarget,
  ModelGroup,
  ModelSelection,
  ModelThinkingLevel,
  ProviderIconSnapshot,
} from "../domain/model";
import type { ModelAgentLimits } from "../domain/model-agent";

/** 模型菜单传给页面的选择，省略等级时沿用该模型配置。 */
export type ModelSelectionInput = {
  entry_id: string;
  thinking_level?: ModelThinkingLevel;
};

/** 页面为菜单选择补充用途，跟随项用于可跟随主控的功能模型。 */
export type ModelSelectionChange =
  | (ModelSelectionInput & {
      target: LlmSelectionTarget;
    })
  | { target: "agent_search"; entry_id: SearchProviderId }
  | { target: AgentFunctionUsage; entry_id: null };

/** 任务入口可见的非敏感单模型摘要。 */
export type ModelSelectionOption = {
  id: string; // ProviderModelConfig.id
  provider_id: string; // 所属供应商实例 ID（ProviderConfig.id）
  provider_name: string; // 所属供应商显示名（Tooltip 消歧）
  model_id: string; // 主展示文本
  agent_limits: ModelAgentLimits; // Agent 空会话展示与运行时共用的实际容量
  thinking_level: ModelThinkingLevel; // 模型当前持久化的全局思考等级
  available_thinking_levels: ModelThinkingLevel[]; // 后端能力解析确认可直接下传的等级
};

/** 选模菜单第 1 级供应商实例摘要（含组别、实例名、图标，按用户排序）。 */
export type ModelSelectionProvider = {
  id: string; // 供应商实例 ID（ProviderConfig.id）
  group: ModelGroup;
  name: string;
  icon: ProviderIconSnapshot | null;
};

/** 选模菜单与任务入口可见的搜索供应商非敏感摘要。 */
export type SearchSelectionOption = Pick<SearchModelEntrySnapshot, "id" | "name" | "icon"> & {
  configured: boolean; // 是否已配置非默认占位符的有效搜索密钥
};

/** renderer 查询与选择命令共用的公开快照。 */
export type ModelSelectionSnapshot = {
  search_models: SearchSelectionOption[];
  model_selection: ModelSelection;
  models: ModelSelectionOption[];
  providers: ModelSelectionProvider[];
};
