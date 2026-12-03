import type { SearchModelEntrySnapshot } from "./model-page";
import type { SearchProviderId } from "../domain/search";
import type {
  ModelSelection,
  LlmSelectionTarget,
  AgentFunctionUsage,
  ModelProviderId,
  ModelThinkingLevel,
  ModelGroup,
  ProviderCatalogEntry,
} from "../domain/model";
import type { ModelAgentLimits } from "../domain/model-agent";

/** 模型菜单传给页面的选择，省略等级时沿用该模型配置。 */
export type ModelSelectionInput = {
  model_id: string;
  thinking_level?: ModelThinkingLevel;
};

/** 页面为菜单选择补充用途，跟随项用于可跟随主控的功能模型。 */
export type ModelSelectionChange =
  | (ModelSelectionInput & {
      target: LlmSelectionTarget;
    })
  | { target: "agent_search"; model_id: SearchProviderId }
  | { target: AgentFunctionUsage; model_id: null };

/** 任务入口可见的非敏感模型摘要。 */
export type ModelSelectionOption = {
  id: string;
  provider: ModelProviderId; // 供应商目录解析后的生效视觉身份
  group: ModelGroup;
  name: string;
  agent_limits: ModelAgentLimits; // Agent 空会话展示与运行时共用的实际容量
  thinking_level: ModelThinkingLevel; // 模型当前持久化的全局思考等级
  available_thinking_levels: ModelThinkingLevel[]; // 后端能力解析确认可直接下传的等级
};

/** 任务选择菜单只携带实际使用的供应商视觉身份，避免按模型重复传输图标。 */
export type ModelSelectionProvider = Pick<ProviderCatalogEntry, "provider_id" | "icon">;

export type SearchSelectionOption = Pick<SearchModelEntrySnapshot, "id" | "name" | "icon">;
/** renderer 查询与选择命令共用的公开快照。 */
export type ModelSelectionSnapshot = {
  search_models: SearchSelectionOption[];
  model_selection: ModelSelection;
  models: ModelSelectionOption[];
  providers: ModelSelectionProvider[];
};
