import { pointerIntersection } from "@dnd-kit/collision";
import { useSortable } from "@dnd-kit/react/sortable";
import { SORTABLE_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { ChevronDown, GripVertical } from "lucide-react";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import type { JSX, ReactNode } from "react";

import type { ProviderEntrySnapshot } from "@shared/model-page";
import { AppButton } from "@frontend/widgets/app-button";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import type { ModelSelectionTarget, ProviderIconSnapshot } from "@domain/model";
import {
  useAntigravityAuthSnapshot,
  useModelAuthSnapshot,
} from "@frontend/app/state/model-auth-store";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";

type ProviderItemChipProps = {
  item: {
    id: string;
    name: string;
    group: ProviderEntrySnapshot["group"] | "search";
  };
  disconnected?: boolean;
  icon: ProviderIconSnapshot | null;
  index: number;
  drag_disabled: boolean;
  usages?: readonly ModelSelectionTarget[];
  menu: ReactNode;
};

/** 只有 LLM 供应商芯片订阅账户连接状态。 */
export function LlmProviderChip(
  props: Omit<ProviderItemChipProps, "item" | "disconnected"> & {
    provider: ProviderEntrySnapshot;
  },
): JSX.Element {
  const { provider, ...chip_props } = props;
  const { auth } = provider;
  const chatgpt = useModelAuthSnapshot(auth === "chatgpt_oauth");
  const antigravity = useAntigravityAuthSnapshot(auth === "antigravity_acp");
  // 连接状态只影响图标颜色，未登录的供应商仍可排序和拖入用途槽。
  const disconnected =
    (auth === "chatgpt_oauth" && !chatgpt?.connected) ||
    (auth === "antigravity_acp" && antigravity?.status !== "connected");
  return (
    <ProviderItemChip
      {...chip_props}
      item={{ id: provider.id, name: provider.name, group: provider.group }}
      disconnected={disconnected}
    />
  );
}

/** 单个供应商条目：左侧手柄支持拖拽排序或拖入顶部用途槽，按钮承接配置菜单并展示旗下模型用途色条并集。 */
export function ProviderItemChip(props: ProviderItemChipProps): JSX.Element {
  const { isDragSource, handleRef, ref } = useSortable({
    ...SORTABLE_OPTIONS,
    // 指针离开条目即撤下排序预览，键盘落点由共享排序插件选择。
    collisionDetector: pointerIntersection,
    group: props.item.group,
    type: props.item.group,
    accept: props.item.group,
    index: props.index,
    id: props.item.id,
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
              <span className="model-page__name-text">{props.item.name}</span>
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
