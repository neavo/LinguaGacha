import type { ModelThinkingLevel, ModelGroup } from "@domain/model";
import type { LocaleKey } from "@frontend/app/locale/locale-context";

/** 模型管理页与任务选择菜单共享同一类型标题词表。 */
export const MODEL_GROUP_TITLE_KEY = {
  preset: "app.model.group.preset",
  custom: "app.model.group.custom",
} as const satisfies Record<ModelGroup, LocaleKey>;

/** 模型管理与任务入口共享同一思考等级文案。 */
export const MODEL_THINKING_LEVEL_LABEL_KEY = {
  DEFAULT: "app.model.thinking_level.default",
  OFF: "app.model.thinking_level.off",
  LOW: "app.model.thinking_level.low",
  MEDIUM: "app.model.thinking_level.medium",
  HIGH: "app.model.thinking_level.high",
  XHIGH: "app.model.thinking_level.xhigh",
  MAX: "app.model.thinking_level.max",
} as const satisfies Record<ModelThinkingLevel, LocaleKey>;

/** 将保持默认移到展示列表末尾，其余等级沿用后端顺序。 */
export function order_model_thinking_levels(
  levels: readonly ModelThinkingLevel[],
): ModelThinkingLevel[] {
  return levels.toSorted((left, right) => Number(left === "DEFAULT") - Number(right === "DEFAULT"));
}
