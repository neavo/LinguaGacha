import type {
  ModelSelectionChange,
  ModelSelectionProvider,
  SearchSelectionOption,
} from "@shared/model-selection";
import { pointerIntersection } from "@dnd-kit/collision";
import { useDroppable } from "@dnd-kit/react";
import { ChevronDown, Network, X } from "lucide-react";
import { useEffect, useMemo, useState, type JSX } from "react";

import {
  DEFAULT_CUSTOM_PROVIDER_ID,
  MODEL_SELECTION_TARGETS,
  type LlmSelectionTarget,
  type ModelSelection,
  type ModelSelectionTarget,
  type ProviderCatalogEntry,
} from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { render_rich_text, type RichTextComponentMap } from "@frontend/app/locale/rich-text";
import { ModelUsageOptions } from "@frontend/features/model-selection/model-selection-menu";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  format_model_selection_tooltip,
  MODEL_THINKING_LEVEL_LABEL_KEY,
  type ModelSelectionMenuOption,
} from "@frontend/features/model-selection/model-selection-meta";
import type { ProviderEntrySnapshot } from "@shared/model-page";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import "@frontend/widgets/inline-action-button.css";

const TOOLTIP_DESCRIPTION_COMPONENTS: RichTextComponentMap = {
  emphasis: (children) => <span className="model-page__usage-tooltip-emphasis">{children}</span>,
};

export type PendingSlotMenu = {
  usage: LlmSelectionTarget;
  provider_id: string;
};

type ModelUsageSlotsProps = {
  providers: readonly ProviderEntrySnapshot[];
  catalog_providers: readonly ProviderCatalogEntry[];
  search_models: readonly SearchSelectionOption[];
  selection: ModelSelection;
  pending_slot_menu?: PendingSlotMenu | null;
  on_clear_pending_slot_menu?: () => void;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
};

/** 顶部 4 用途槽共用一份 3 级选模数据，支持拖入多模型供应商时自动展开到指定供应商二级菜单。 */
export function ModelUsageSlots(props: ModelUsageSlotsProps): JSX.Element {
  const { selection_providers, models } = useMemo(() => {
    const icon_by_template = new Map(
      props.catalog_providers.map((entry) => [entry.provider_id, entry.icon]),
    );
    const fallback_icon = icon_by_template.get(DEFAULT_CUSTOM_PROVIDER_ID) ?? null;
    const selection_providers: ModelSelectionProvider[] = [];
    const models: ModelSelectionMenuOption[] = [];
    for (const provider of props.providers) {
      selection_providers.push({
        id: provider.id,
        group: provider.group,
        name: provider.name,
        icon: icon_by_template.get(provider.provider) ?? fallback_icon,
      });
      for (const model of provider.models) {
        models.push({
          id: model.id,
          provider_id: provider.id,
          provider_name: provider.name,
          model_id: model.model_id,
          thinking_level: model.thinking.level,
          available_thinking_levels: model.available_thinking_levels,
        });
      }
    }
    return { selection_providers, models };
  }, [props.catalog_providers, props.providers]);

  return (
    <div className="model-page__usage-slots">
      {MODEL_SELECTION_TARGETS.map((usage) => (
        <ModelUsageSlotCard
          key={usage}
          usage={usage}
          models={models}
          providers={selection_providers}
          search_models={props.search_models}
          selection={props.selection}
          pending_provider_id={
            props.pending_slot_menu?.usage === usage
              ? props.pending_slot_menu.provider_id
              : undefined
          }
          on_clear_pending={props.on_clear_pending_slot_menu}
          disabled={props.disabled}
          on_select={props.on_select}
        />
      ))}
    </div>
  );
}

type ModelUsageSlotCardProps = {
  usage: ModelSelectionTarget;
  models: readonly ModelSelectionMenuOption[];
  providers: readonly ModelSelectionProvider[];
  search_models: readonly SearchSelectionOption[];
  selection: ModelSelection;
  pending_provider_id?: string | undefined;
  on_clear_pending?: (() => void) | undefined;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
};

/** 用途槽接受拖入绑定，已指定模型的功能用途可一键恢复跟随。 */
function ModelUsageSlotCard(props: ModelUsageSlotCardProps): JSX.Element {
  const { usage, pending_provider_id, on_clear_pending } = props;
  const selected_id = props.selection[usage];
  const { t } = useI18n();
  const [menu_open, set_menu_open] = useState(false);

  // 拖入多模型供应商时通过受控意图打开下拉菜单，并在关闭或选定后释放。
  useEffect(() => {
    if (pending_provider_id !== undefined) {
      set_menu_open(true);
    }
  }, [pending_provider_id]);

  const { ref, isDropTarget } = useDroppable({
    collisionDetector: pointerIntersection,
    id: `usage-slot:${usage}`,
    disabled: props.disabled,
    data: { usage },
    accept: usage === "agent_search" ? "search" : ["llm_preset", "llm_user"],
  });

  const search_model =
    usage === "agent_search"
      ? props.search_models.find((item) => item.id === selected_id)
      : undefined;
  const llm_model =
    usage === "agent_search" ? undefined : props.models.find((item) => item.id === selected_id);
  const following = selected_id === null;
  const usage_label = t(`app.model.usage.${usage}`);
  const follow_label = t("app.model.usage.follow");
  const value_label = following
    ? follow_label
    : (search_model?.name ?? llm_model?.model_id ?? t("app.model.selection.unavailable"));
  const icon = search_model
    ? search_model.icon
    : find_model_provider_icon(props.providers, llm_model?.provider_id);
  // 仅可跟随的功能用途槽支持一键恢复跟随主控模型。
  const follow =
    usage === "agent" || usage === "agent_search"
      ? undefined
      : () => props.on_select({ target: usage, entry_id: null });
  const selected_tooltip_summary =
    llm_model !== undefined
      ? format_model_selection_tooltip(
          llm_model,
          t(MODEL_THINKING_LEVEL_LABEL_KEY[llm_model.thinking_level]),
        )
      : null;

  /** 同步下拉展开状态，菜单关闭时清掉拖拽触发的待展开供应商意图。 */
  function handle_open_change(open: boolean): void {
    set_menu_open(open);
    if (!open && pending_provider_id !== undefined) {
      on_clear_pending?.();
    }
  }

  return (
    <div
      ref={ref}
      className="model-page__usage-slot"
      data-usage={usage}
      data-drop-target={isDropTarget ? "true" : undefined}
    >
      <AppDropdownMenu open={menu_open} onOpenChange={handle_open_change}>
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
                      <span className="model-page__usage-value">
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
          <TooltipContent side="bottom" className="flex-col items-start gap-1">
            {selected_tooltip_summary !== null ? (
              <span className="model-page__usage-tooltip-emphasis">{selected_tooltip_summary}</span>
            ) : null}
            <span className="model-page__usage-tooltip-text">
              {render_rich_text(
                t(`app.model.usage.${usage}_description`),
                TOOLTIP_DESCRIPTION_COMPONENTS,
              )}
            </span>
          </TooltipContent>
        </Tooltip>
        <AppDropdownMenuContent align="start">
          {/* 切换待展开供应商时通过换 key 重新挂载，触发二级菜单初始展开。 */}
          <ModelUsageOptions
            key={pending_provider_id ?? "default"}
            usage={usage}
            models={props.models}
            providers={props.providers}
            search_models={props.search_models}
            value={selected_id}
            initial_open_provider_id={pending_provider_id}
            disabled={props.disabled}
            on_select={(change) => {
              props.on_select(change);
              if (pending_provider_id !== undefined) on_clear_pending?.();
            }}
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
