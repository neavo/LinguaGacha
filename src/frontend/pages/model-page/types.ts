import type { ModelSpeedLevel } from "@domain/model";
import type { LocaleKey } from "@frontend/app/locale/locale-context";

/** 供应商弹窗摘要、Tooltip 与模型编辑弹窗共用同一速度等级文案。 */
export const MODEL_SPEED_LEVEL_LABEL_KEY = {
  STANDARD: "model_page.fields.speed.standard",
  FAST: "model_page.fields.speed.fast",
  ULTRAFAST: "model_page.fields.speed.ultrafast",
  DEFAULT: "model_page.fields.speed.default",
} as const satisfies Record<ModelSpeedLevel, LocaleKey>;

/** 模型管理页当前打开的设置弹窗目标。 */
export type ModelDialogState =
  | null
  | {
      kind: "provider";
      provider_id: string;
    }
  | {
      kind: "search_basic";
      config_id: string;
    };

/** 模型管理页需要用户二次确认的危险/重置动作目标。 */
export type ModelConfirmState =
  | null
  | { kind: "logout" }
  | { kind: "delete"; provider_id: string }
  | { kind: "reset"; provider_id: string }
  | { kind: "reset_search"; config_id: string };

/** 主动令当前聚焦元素失焦，以便在关闭弹窗或触发远端操作前先落盘自动保存输入。 */
export function blur_active_element(): void {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}
