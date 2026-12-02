import { pointerIntersection } from "@dnd-kit/collision";
import { useDroppable } from "@dnd-kit/react";
import { ChevronDown, X } from "lucide-react";
import { useState, type JSX } from "react";

import {
  MODEL_SELECTION_TARGETS,
  type ModelSelection,
  type ModelSelectionTarget,
  type ProviderIconSnapshot,
} from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { render_rich_text, type RichTextComponentMap } from "@frontend/app/locale/rich-text";
import {
  ModelSelectionFollowItem,
  ModelSelectionOptions,
} from "@frontend/features/model-selection/model-selection-menu";
import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuSeparator,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import type { ModelSelectionChange } from "@shared/model-selection";
import { ModelProviderIcon } from "./model-provider-icon";
import "@frontend/widgets/inline-action-button.css";

const TOOLTIP_DESCRIPTION_COMPONENTS: RichTextComponentMap = {
  emphasis: (children) => <span className="model-page__usage-tooltip-emphasis">{children}</span>,
};

type ModelUsageSlotsProps = {
  models: readonly ModelEntrySnapshot[];
  selection: ModelSelection;
  disabled: boolean;
  resolve_icon: (provider: string) => ProviderIconSnapshot | null;
  on_select: (change: ModelSelectionChange) => void;
};

/** 顶部独立功能模型槽位，支持点击两级直选与拖入绑定，并可一键恢复跟随主控。 */
export function ModelUsageSlots(props: ModelUsageSlotsProps): JSX.Element {
  return (
    <div className="model-page__usage-slots">
      {MODEL_SELECTION_TARGETS.map((usage) => (
        <ModelUsageSlotCard {...props} key={usage} usage={usage} />
      ))}
    </div>
  );
}

/** 单个用途槽位；可跟随用途已指定模型时提供右上角一键恢复按钮。 */
function ModelUsageSlotCard(
  props: ModelUsageSlotsProps & { usage: ModelSelectionTarget },
): JSX.Element {
  const { usage } = props;
  const selected_id = props.selection[usage];
  const { t } = useI18n();
  const [menu_open, set_menu_open] = useState(false);
  const { ref, isDropTarget } = useDroppable({
    collisionDetector: pointerIntersection,
    id: `usage-slot:${usage}`,
    disabled: props.disabled,
    data: { usage },
  });

  const selected_model = props.models.find((model) => model.id === selected_id);
  const following = usage !== "agent" && selected_id === null;
  const usage_label = t(`app.model.usage.${usage}`);
  const follow_label = t("app.model.usage.follow");
  const value_label = following
    ? follow_label
    : selected_model?.name || selected_model?.id || t("app.model.selection.unavailable");
  const icon = selected_model ? props.resolve_icon(selected_model.provider) : null;
  const follow =
    usage === "agent" ? undefined : () => props.on_select({ target: usage, model_id: null });

  return (
    <div
      ref={ref}
      className="model-page__usage-slot"
      data-usage={usage}
      data-assigned={following ? undefined : "true"}
      data-drop-target={isDropTarget ? "true" : undefined}
    >
      <AppDropdownMenu open={menu_open} onOpenChange={set_menu_open}>
        <Tooltip disabled={menu_open}>
          <TooltipTrigger
            render={
              <TooltipTarget className="model-page__usage-trigger-target">
                <AppDropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      className="model-page__usage-trigger"
                      disabled={props.disabled}
                      aria-label={`${usage_label}: ${value_label}`}
                    >
                      <span className="model-page__usage-head">
                        <span className="model-page__usage-dot" aria-hidden="true" />
                        <span className="model-page__usage-title">{usage_label}</span>
                      </span>
                      <span
                        className="model-page__usage-value"
                        data-following={following ? "true" : undefined}
                      >
                        <ModelProviderIcon icon={icon} />
                        <span className="model-page__usage-name">{value_label}</span>
                        <ChevronDown className="model-page__usage-chevron" aria-hidden="true" />
                      </span>
                    </button>
                  }
                />
              </TooltipTarget>
            }
          />
          <TooltipContent side="bottom">
            <span className="model-page__usage-tooltip-text">
              {render_rich_text(
                t(`app.model.usage.${usage}_description`),
                TOOLTIP_DESCRIPTION_COMPONENTS,
              )}
            </span>
          </TooltipContent>
        </Tooltip>
        <AppDropdownMenuContent align="start">
          {follow === undefined ? null : (
            <>
              <ModelSelectionFollowItem
                selected={following}
                disabled={props.disabled}
                on_select={follow}
              />
              <AppDropdownMenuSeparator />
            </>
          )}
          <ModelSelectionOptions
            models={props.models}
            value={selected_id ?? ""}
            disabled={props.disabled}
            on_select={({ model_id }) => props.on_select({ target: usage, model_id })}
          />
        </AppDropdownMenuContent>
      </AppDropdownMenu>

      {follow && !following ? (
        <button
          type="button"
          className="inline-action-button model-page__usage-clear"
          disabled={props.disabled}
          aria-label={follow_label}
          onClick={follow}
        >
          <X aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
