import { is_json_record } from "../domain/json";
import {
  Model,
  is_model_thinking_level,
  normalize_model_selection,
  type ModelSelection,
  type AgentFunctionUsage,
  type ModelThinkingLevel,
  type ModelGroup,
} from "../domain/model";
import { parse_model_agent_limits, type ModelAgentLimits } from "../domain/model-agent";

/** 模型菜单传给页面的选择，省略等级时沿用该模型配置。 */
export type ModelSelectionInput = {
  model_id: string;
  thinking_level?: ModelThinkingLevel;
};

/** 页面为菜单选择补充用途，跟随项用于 Agent 子模型。 */
export type ModelSelectionChange =
  | (ModelSelectionInput & {
      target: "translation" | "agent" | AgentFunctionUsage;
    })
  | { target: AgentFunctionUsage; model_id: null };

/** 任务入口可见的非敏感模型摘要。 */
export type ModelSelectionOption = {
  id: string;
  group: ModelGroup;
  name: string;
  agent_limits: ModelAgentLimits; // Agent 空会话展示与运行时共用的实际容量
  thinking_level: ModelThinkingLevel; // 模型当前持久化的全局思考等级
  available_thinking_levels: ModelThinkingLevel[]; // 后端能力解析确认可直接下传的等级
};

/** renderer 查询与选择命令共用的公开快照。 */
export type ModelSelectionSnapshot = {
  model_selection: ModelSelection;
  models: ModelSelectionOption[];
};

/** GET 与 POST 回包统一收窄，只接收任务入口直接控制所需的非敏感配置。 */
export function normalize_model_selection_snapshot(value: unknown): ModelSelectionSnapshot {
  const record = is_json_record(value) ? value : {};
  const raw_models = Array.isArray(record["models"]) ? record["models"] : [];
  const models = raw_models.flatMap((item): ModelSelectionOption[] => {
    if (!is_json_record(item)) return [];
    const id = typeof item["id"] === "string" ? item["id"].trim() : "";
    const agent_limits = parse_model_agent_limits(item["agent_limits"]);
    const available_thinking_levels = Array.isArray(item["available_thinking_levels"])
      ? item["available_thinking_levels"].filter(is_model_thinking_level)
      : [];
    if (
      id === "" ||
      (item["group"] !== "preset" && item["group"] !== "custom") ||
      agent_limits === null
    )
      return [];
    return [
      {
        id,
        group: item["group"],
        name: typeof item["name"] === "string" ? item["name"].trim() : "",
        agent_limits,
        thinking_level: Model.normalize_thinking_level(item["thinking_level"]),
        available_thinking_levels,
      },
    ];
  });
  return {
    model_selection: normalize_model_selection(record["model_selection"]),
    models,
  };
}
