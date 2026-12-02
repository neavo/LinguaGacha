import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  type ModelGroup,
  type ModelProviderId,
  type ModelThinkingLevel,
  type ProviderIconSnapshot,
} from "@domain/model";
import type { LocaleKey } from "@frontend/app/locale/locale-context";
import type { ModelSelectionOption, ModelSelectionProvider } from "@shared/model-selection";

/** 菜单只读取模型身份和思考配置。 */
export type ModelSelectionMenuOption = Omit<ModelSelectionOption, "agent_limits">;

/** 管理页保留原供应商 ID。供应商已移除时，与后端目录一样使用自定义供应商。 */
export function find_model_provider_icon(
  providers: readonly ModelSelectionProvider[],
  provider_id: ModelProviderId | undefined,
): ProviderIconSnapshot | null {
  if (provider_id === undefined) return null;
  const provider =
    providers.find((entry) => entry.provider_id === provider_id) ??
    providers.find((entry) => entry.provider_id === DEFAULT_CUSTOM_PROVIDER_ID);
  return provider?.icon ?? null;
}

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
