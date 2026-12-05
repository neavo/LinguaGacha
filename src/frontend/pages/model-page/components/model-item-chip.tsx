import { pointerIntersection } from "@dnd-kit/collision";
import { useSortable } from "@dnd-kit/react/sortable";
import { SORTABLE_OPTIONS } from "@frontend/widgets/interactions/sortable";
import { ChevronDown, GripVertical } from "lucide-react";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import type { JSX, ReactNode } from "react";

import type { ProviderEntrySnapshot } from "@shared/model-page";
import { AppButton } from "@frontend/widgets/app-button";
import { AppDropdownMenu, AppDropdownMenuTrigger } from "@frontend/widgets/app-dropdown-menu";
import {
  is_provider_suspended,
  type ModelSelectionTarget,
  type ProviderIconSnapshot,
} from "@domain/model";
import { useModelAuthSnapshot } from "@frontend/app/state/model-auth-store";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";

type ProviderItemChipProps = {
  item: {
    id: string;
    name: string;
    group: ProviderEntrySnapshot["group"] | "search";
  };
  disconnected?: boolean;
  disabled_tooltip?: string | undefined; // 暂下架供应商的按钮悬停说明，设置后禁用菜单但保留拖拽排序
  icon: ProviderIconSnapshot | null;
  index: number;
  drag_disabled: boolean;
  usages?: readonly ModelSelectionTarget[];
  menu: ReactNode;
};

/** 只有 LLM 供应商芯片订阅账户连接状态。 */
export function LlmProviderChip(
  props: Omit<ProviderItemChipProps, "item" | "disconnected" | "disabled_tooltip"> & {
    provider: ProviderEntrySnapshot;
  },
): JSX.Element {
  const { t } = useI18n();
  const { provider, ...chip_props } = props;
  const { auth } = provider;
  const suspended = is_provider_suspended(provider.provider);
  const chatgpt = useModelAuthSnapshot(auth === "siwc");
  // 连接状态只影响图标颜色，未登录或暂下架供应商仍可在同组内拖拽排序。
  const disconnected = suspended || (auth === "siwc" && !chatgpt?.connected);
  return (
    <ProviderItemChip
      {...chip_props}
      item={{ id: provider.id, name: provider.name, group: provider.group }}
      disconnected={disconnected}
      disabled_tooltip={suspended ? t("model_page.antigravity.suspended_tooltip") : undefined}
    />
  );
}

/** 单个供应商条目：左侧手柄支持拖拽排序或拖入顶部用途槽，按钮承接配置菜单并展示旗下模型用途色条并集。 */
export function ProviderItemChip(props: ProviderItemChipProps): JSX.Element {
  const { isDragSource, handleRef, ref } = useSortable({
    ...SORTABLE_OPTIONS,
    collisionDetector: pointerIntersection, // 仅指针落入芯片盒内才触发换位，间隙与留白由卡片容器承接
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

      {props.disabled_tooltip !== undefined ? (
        <Tooltip disabled={isDragSource}>
          <TooltipTrigger
            render={
              <TooltipTarget>
                <AppButton
                  type="button"
                  variant="outline"
                  disabled
                  className="model-page__name-trigger"
                >
                  <span className="model-page__name-text">{props.item.name}</span>
                </AppButton>
              </TooltipTarget>
            }
          />
          <TooltipContent>{props.disabled_tooltip}</TooltipContent>
        </Tooltip>
      ) : (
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
      )}
    </div>
  );
}
