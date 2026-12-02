import { useSortable } from "@dnd-kit/react/sortable";
import { SORTABLE_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { ChevronDown, GripVertical } from "lucide-react";
import { ModelProviderIcon } from "./model-provider-icon";
import type { JSX, ReactNode } from "react";

import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import { AppButton } from "@frontend/widgets/app-button";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import {
  useAntigravityAuthSnapshot,
  useModelAuthSnapshot,
} from "@frontend/app/state/model-auth-store";
import { get_model_access, type ProviderIconSnapshot } from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipTarget } from "@frontend/shadcn/tooltip";

type ModelItemChipProps = {
  model: ModelEntrySnapshot;
  icon: ProviderIconSnapshot | null;
  index: number;
  drag_disabled: boolean;
  menu: ReactNode;
};

/** 单个模型条目只承接拖拽与配置菜单，不表达任务用途选择。 */
export function ModelItemChip(props: ModelItemChipProps): JSX.Element {
  const { t } = useI18n();
  const access = get_model_access(props.model);
  const auth = useModelAuthSnapshot(access === "chatgpt");
  const acp = useAntigravityAuthSnapshot(access === "antigravity");
  const connected =
    access === "chatgpt"
      ? auth?.connected === true
      : access === "antigravity"
        ? acp?.status === "connected"
        : undefined;
  const pinned = props.model.group === "preset";
  const drag_label = t(props.drag_disabled ? "app.drag.disabled" : "app.drag.enabled");
  const {
    isDragSource: isDragging,
    handleRef,
    ref,
  } = useSortable({
    ...SORTABLE_OPTIONS,
    index: props.index,
    id: props.model.id,
    disabled: props.drag_disabled || pinned,
  });

  return (
    <div
      ref={ref}
      className="model-page__item-chip"
      data-dragging={isDragging ? "true" : undefined}
      data-auth-state={
        connected === undefined ? undefined : connected ? "connected" : "disconnected"
      }
    >
      {pinned ? null : (
        <Tooltip disabled={isDragging}>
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
      )}

      <AppDropdownMenu>
        <AppDropdownMenuTrigger
          render={
            <AppButton type="button" variant="outline" className="model-page__name-trigger">
              {pinned && <ModelProviderIcon icon={props.icon} />}
              <span className="model-page__name-text">{props.model.name}</span>
              <ChevronDown data-icon="inline-end" />
            </AppButton>
          }
        />
        {props.menu}
      </AppDropdownMenu>
    </div>
  );
}
