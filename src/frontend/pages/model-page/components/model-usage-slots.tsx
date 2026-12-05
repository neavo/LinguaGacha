import type {
  ModelSelectionChange,
  ModelSelectionProvider,
  SearchSelectionOption,
} from "@shared/model-selection";
import { pointerIntersection } from "@dnd-kit/collision";
import { useDroppable } from "@dnd-kit/react";
import { ChevronDown, Network, X } from "lucide-react";
import { useMemo, useState, type JSX } from "react";

import {
  MODEL_SELECTION_TARGETS,
  is_provider_suspended,
  type LlmSelectionTarget,
  type ModelSelection,
  type ModelSelectionTarget,
  type ProviderIconSnapshot,
} from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  ModelUsageOptions,
  ProviderModelOptions,
} from "@frontend/features/model-selection/model-selection-menu";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  type ModelSelectionMenuOption,
} from "@frontend/features/model-selection/model-selection-meta";
import type { ProviderEntrySnapshot } from "@shared/model-page";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuGroup,
  AppDropdownMenuLabel,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import "@frontend/widgets/inline-action-button.css";

/** 拖入多模型供应商后，驱动目标用途槽直出单供应商模型菜单的临时意图。 */
export type PendingSlotMenu = {
  usage: LlmSelectionTarget;
  provider_id: string;
};

type ModelUsageSlotsProps = {
  providers: readonly ProviderEntrySnapshot[];
  resolve_icon: (provider: string) => ProviderIconSnapshot | null;
  search_models: readonly SearchSelectionOption[];
  selection: ModelSelection;
  pending_slot_menu?: PendingSlotMenu | null;
  on_clear_pending_slot_menu?: () => void;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
};

/** 顶部 4 用途槽共用一份 3 级选模数据，拖入多模型供应商时直出该供应商的模型列表。 */
export function ModelUsageSlots(props: ModelUsageSlotsProps): JSX.Element {
  // 拍平两层供应商快照，供 4 个用途槽共用选模菜单数据。
  const { selection_providers, models } = useMemo(() => {
    const selection_providers: ModelSelectionProvider[] = [];
    const models: ModelSelectionMenuOption[] = [];
    for (const provider of props.providers) {
      if (is_provider_suspended(provider.provider)) continue;
      selection_providers.push({
        id: provider.id,
        group: provider.group,
        name: provider.name,
        icon: props.resolve_icon(provider.provider),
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
  }, [props.providers, props.resolve_icon]);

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
  const [prev_pending_provider_id, set_prev_pending_provider_id] = useState<string | undefined>(
    undefined,
  );
  // 拖入多模型供应商时在渲染期同步展开菜单，避免额外的 effect 渲染帧。
  if (pending_provider_id !== prev_pending_provider_id) {
    set_prev_pending_provider_id(pending_provider_id);
    if (pending_provider_id !== undefined) set_menu_open(true);
  }

  // 搜索槽仅接收搜索分组芯片；其余用途槽仅接收可选 LLM 芯片（排除已下架供应商）。
  const { ref, isDropTarget } = useDroppable({
    collisionDetector: pointerIntersection,
    id: `usage-slot:${usage}`,
    disabled: props.disabled,
    data: { usage },
    accept:
      usage === "agent_search"
        ? "search"
        : (source) =>
            (source.type === "llm_preset" || source.type === "llm_user") &&
            props.providers.some((provider) => provider.id === source.id),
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

  // 拖拽触发单供应商直选时解析目标供应商及其模型列表。
  const pending_provider =
    usage === "agent_search" || pending_provider_id === undefined
      ? undefined
      : props.providers.find((provider) => provider.id === pending_provider_id);
  const pending_provider_models =
    pending_provider === undefined
      ? []
      : props.models.filter((model) => model.provider_id === pending_provider.id);
  const showing_pending_provider =
    usage !== "agent_search" &&
    pending_provider !== undefined &&
    pending_provider_models.length > 0; // 同时为 JSX 收窄 usage 为 LlmSelectionTarget

  /** 同步下拉展开状态；关闭动画未结束时主动重开则立刻切回完整选模菜单。 */
  function handle_open_change(open: boolean): void {
    set_menu_open(open);
    if (open && pending_provider_id !== undefined) {
      on_clear_pending?.();
    }
  }

  /** 等关闭动画完成后再清掉拖拽触发的单供应商视图，避免退场瞬间内容闪烁。 */
  function handle_open_change_complete(open: boolean): void {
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
      <AppDropdownMenu
        open={menu_open}
        onOpenChange={handle_open_change}
        onOpenChangeComplete={handle_open_change_complete}
      >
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
          <TooltipContent side="bottom">
            <span className="model-page__usage-tooltip-text">
              {t(`app.model.usage.${usage}_description`)}
            </span>
          </TooltipContent>
        </Tooltip>
        <AppDropdownMenuContent
          align="start"
          className={showing_pending_provider ? "model-selection__model-content" : undefined}
        >
          {showing_pending_provider ? (
            <AppDropdownMenuGroup>
              <AppDropdownMenuLabel className="flex items-center gap-1.5">
                <ModelProviderIcon icon={pending_provider.icon} />
                <span className="min-w-0 max-w-60 truncate">{pending_provider.name}</span>
              </AppDropdownMenuLabel>
              <ProviderModelOptions
                usage={usage}
                models={pending_provider_models}
                value={selected_id ?? ""}
                disabled={props.disabled}
                on_select={(change) => {
                  props.on_select({ target: usage, ...change });
                }}
              />
            </AppDropdownMenuGroup>
          ) : (
            <ModelUsageOptions
              usage={usage}
              models={props.models}
              providers={props.providers}
              search_models={props.search_models}
              value={selected_id}
              disabled={props.disabled}
              on_select={props.on_select}
            />
          )}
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
