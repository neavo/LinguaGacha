import { pointerIntersection } from "@dnd-kit/collision";
import { useDroppable } from "@dnd-kit/react";
import { ChevronDown, Network, X } from "lucide-react";
import { useState, type JSX } from "react";

import {
  MODEL_SELECTION_TARGETS,
  type ModelSelection,
  type ModelSelectionTarget,
} from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { render_rich_text, type RichTextComponentMap } from "@frontend/app/locale/rich-text";
import {
  ModelSelectionFollowItem,
  ModelSelectionOptions,
} from "@frontend/features/model-selection/model-selection-menu";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  type ModelSelectionMenuOption,
} from "@frontend/features/model-selection/model-selection-meta";
import type { ModelEntrySnapshot } from "@frontend/pages/model-page/types";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuSeparator,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import type { ModelSelectionChange, ModelSelectionProvider } from "@shared/model-selection";
import "@frontend/widgets/inline-action-button.css";

const TOOLTIP_DESCRIPTION_COMPONENTS: RichTextComponentMap = {
  emphasis: (children) => <span className="model-page__usage-tooltip-emphasis">{children}</span>,
};

type ModelUsageSlotsProps = {
  models: readonly ModelEntrySnapshot[];
  providers: readonly ModelSelectionProvider[];
  selection: ModelSelection;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
};

/** 三个用途槽共用一份菜单选项。点击模型沿用当前等级，展开后可单独选级。 */
export function ModelUsageSlots(props: ModelUsageSlotsProps): JSX.Element {
  const models: ModelSelectionMenuOption[] = props.models.map((model) => ({
    id: model.id,
    provider: model.provider,
    name: model.name,
    group: model.group,
    thinking_level: model.thinking.level,
    available_thinking_levels: model.available_thinking_levels,
  }));
  return (
    <div className="model-page__usage-slots">
      {MODEL_SELECTION_TARGETS.map((usage) => (
        <ModelUsageSlotCard {...props} key={usage} models={models} usage={usage} />
      ))}
    </div>
  );
}

type ModelUsageSlotCardProps = Omit<ModelUsageSlotsProps, "models"> & {
  models: readonly ModelSelectionMenuOption[];
  usage: ModelSelectionTarget;
};

/** 用途槽接受拖入绑定，已指定模型的功能用途可一键恢复跟随。 */
function ModelUsageSlotCard(props: ModelUsageSlotCardProps): JSX.Element {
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
  const icon = find_model_provider_icon(props.providers, selected_model?.provider);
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
                        {following ? (
                          <Network className="size-4 shrink-0" aria-hidden="true" />
                        ) : (
                          <ModelProviderIcon icon={icon} />
                        )}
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
                usage={usage}
                selected={following}
                disabled={props.disabled}
                on_select={follow}
              />
              <AppDropdownMenuSeparator />
            </>
          )}
          <ModelSelectionOptions
            usage={usage}
            models={props.models}
            providers={props.providers}
            value={selected_id ?? ""}
            disabled={props.disabled}
            on_select={(change) => props.on_select({ target: usage, ...change })}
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
