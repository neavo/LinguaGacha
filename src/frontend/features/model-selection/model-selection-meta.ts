import type { ModelThinkingLevel, ProviderIconSnapshot } from "@domain/model";
import type { LocaleKey } from "@frontend/app/locale/locale-context";
import type { ModelSelectionOption, ModelSelectionProvider } from "@shared/model-selection";

/** 菜单只读取模型身份、归属供应商和思考配置。 */
export type ModelSelectionMenuOption = Omit<ModelSelectionOption, "agent_limits">;

/** 按供应商实例 ID 查找已解析的图标快照。 */
export function find_model_provider_icon(
  providers: readonly Pick<ModelSelectionProvider, "id" | "icon">[],
  provider_id: string | undefined,
): ProviderIconSnapshot | null {
  if (provider_id === undefined) return null;
  return providers.find((entry) => entry.id === provider_id)?.icon ?? null;
}

/** 统一拼接「供应商名 · model_id（· 思考等级）」供 Tooltip 消歧。 */
export function format_model_selection_tooltip(
  model: Pick<ModelSelectionMenuOption, "provider_name" | "model_id">,
  thinking_label?: string | null,
): string {
  const parts = [model.provider_name, model.model_id, thinking_label].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.join(" · ");
}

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
