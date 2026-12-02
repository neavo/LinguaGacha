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
import {
  get_model_access,
  type ModelSelectionTarget,
  type ProviderIconSnapshot,
} from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipTarget } from "@frontend/shadcn/tooltip";

type ModelItemChipProps = {
  model: ModelEntrySnapshot;
  icon: ProviderIconSnapshot | null;
  index: number;
  drag_disabled: boolean;
  usages?: readonly ModelSelectionTarget[];
  menu: ReactNode;
};

/** 单个模型条目：左侧手柄支持拖拽排序或拖入顶部用途槽，按钮承接配置菜单并展示用途装饰条。 */
export function ModelItemChip(props: ModelItemChipProps): JSX.Element {
  const access = get_model_access(props.model);
  const auth = useModelAuthSnapshot(access === "chatgpt");
  const acp = useAntigravityAuthSnapshot(access === "antigravity");
  const connected =
    access === "chatgpt"
      ? auth?.connected === true
      : access === "antigravity"
        ? acp?.status === "connected"
        : undefined;

  const preset = props.model.group === "preset";
  const show_handle = !preset || connected !== false;
  // 预设模型只可拖出，自定义模型还可接收组内排序。
  const { isDragSource, handleRef, ref } = useSortable({
    ...SORTABLE_OPTIONS,
    group: props.model.group,
    index: props.index,
    id: props.model.id,
    disabled: {
      draggable: props.drag_disabled || !show_handle,
      droppable: props.drag_disabled || preset,
    },
  });
  const { t } = useI18n();
  const drag_label = t(
    props.drag_disabled
      ? "app.drag.disabled"
      : props.model.group === "preset"
        ? "app.drag.handle"
        : "app.drag.enabled",
  );
  const usages = props.usages ?? [];

  return (
    <div
      ref={ref}
      className="model-page__item-chip"
      data-dragging={isDragSource ? "true" : undefined}
      data-auth-state={
        connected === undefined ? undefined : connected ? "connected" : "disconnected"
      }
    >
      {show_handle ? (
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
      ) : null}

      <AppDropdownMenu>
        <AppDropdownMenuTrigger
          render={
            <AppButton type="button" variant="outline" className="model-page__name-trigger">
              {!show_handle && <ModelProviderIcon icon={props.icon} />}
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
