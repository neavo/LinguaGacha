import { pointerIntersection } from "@dnd-kit/collision";
import { useSortable } from "@dnd-kit/react/sortable";
import { SORTABLE_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { ChevronDown, GripVertical } from "lucide-react";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import type { JSX, ReactNode } from "react";

import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import { AppButton } from "@frontend/widgets/app-button";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import {
  get_model_access,
  type ModelSelectionTarget,
  type ProviderIconSnapshot,
} from "@domain/model";
import {
  useAntigravityAuthSnapshot,
  useModelAuthSnapshot,
} from "@frontend/app/state/model-auth-store";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipTarget } from "@frontend/shadcn/tooltip";

type ModelItemChipProps = {
  model: Pick<ModelEntrySnapshot, "name" | "id"> & {
    group: ModelEntrySnapshot["group"] | "search";
  };
  disconnected?: boolean;
  icon: ProviderIconSnapshot | null;
  index: number;
  drag_disabled: boolean;
  usages?: readonly ModelSelectionTarget[];
  menu: ReactNode;
};

/** 只有 LLM 芯片订阅账户连接状态。 */
export function LlmItemChip(
  props: Omit<ModelItemChipProps, "model" | "disconnected"> & { model: ModelEntrySnapshot },
): JSX.Element {
  const access = get_model_access(props.model);
  const chatgpt = useModelAuthSnapshot(access === "chatgpt");
  const antigravity = useAntigravityAuthSnapshot(access === "antigravity");
  // 连接状态只影响图标颜色，未登录的模型仍可排序和分配用途。
  const disconnected =
    (access === "chatgpt" && !chatgpt?.connected) ||
    (access === "antigravity" && antigravity?.status !== "connected");
  return <ModelItemChip {...props} disconnected={disconnected} />;
}

/** 单个模型条目：左侧手柄支持拖拽排序或拖入顶部用途槽，按钮承接配置菜单并展示用途装饰条。 */
export function ModelItemChip(props: ModelItemChipProps): JSX.Element {
  const { isDragSource, handleRef, ref } = useSortable({
    ...SORTABLE_OPTIONS,
    // 指针离开条目即撤下排序预览，键盘落点由共享排序插件选择。
    collisionDetector: pointerIntersection,
    group: props.model.group,
    type: props.model.group,
    accept: props.model.group,
    index: props.index,
    id: props.model.id,
    disabled: props.drag_disabled,
  });
  const { t } = useI18n();
  const drag_label = t(props.drag_disabled ? "app.drag.disabled" : "app.drag.enabled");
  const usages = props.usages ?? [];

  return (
    <div
      ref={ref}
      className="model-page__item-chip"
      data-disconnected={props.disconnected || undefined}
      data-dragging={isDragSource ? "true" : undefined}
    >
      <Tooltip disabled={isDragSource}>
        <TooltipTrigger
          render={
            <TooltipTarget className="model-page__drag-slot">
              <AppButton
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={props.drag_disabled}
                className="model-page__drag-handle"
                aria-label={drag_label}
                ref={handleRef}
              >
                <ModelProviderIcon icon={props.icon} />
                <GripVertical className="model-page__grip" aria-hidden="true" />
              </AppButton>
            </TooltipTarget>
          }
        />
        <TooltipContent>{drag_label}</TooltipContent>
      </Tooltip>

      <AppDropdownMenu>
        <AppDropdownMenuTrigger
          render={
            <AppButton type="button" variant="outline" className="model-page__name-trigger">
              <span className="model-page__name-text">{props.model.name}</span>
              <ChevronDown data-icon="inline-end" />
              {usages.length > 0 ? (
                <span className="model-page__usage-bars" aria-hidden="true">
                  {usages.map((usage) => (
                    <span key={usage} className="model-page__usage-bar" data-usage={usage} />
                  ))}
                </span>
              ) : null}
            </AppButton>
          }
        />
        {props.menu}
      </AppDropdownMenu>
    </div>
  );
}
