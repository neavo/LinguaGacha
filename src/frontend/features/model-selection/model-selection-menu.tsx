import { LevelOptions } from "./level-options";
import { type JSX } from "react";
import { Network } from "lucide-react";

import { MODEL_GROUPS, type ModelSelectionTarget, type ModelThinkingLevel } from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenuItem,
  AppDropdownMenuSeparator,
  AppDropdownMenuRadioGroup,
  AppDropdownMenuRadioItem,
  AppDropdownMenuSub,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import { useAppDropdownMenuClose } from "@frontend/widgets/app-dropdown-menu-context";
import { read_selected_model, type ModelSelectionController } from "./use-model-selection";
import {
  find_model_provider_icon,
  MODEL_THINKING_LEVEL_LABEL_KEY,
  type ModelSelectionMenuOption,
} from "./model-selection-meta";
import { ModelProviderIcon } from "./model-provider-icon";
import type {
  SearchSelectionOption,
  ModelSelectionChange,
  ModelSelectionInput,
  ModelSelectionProvider,
} from "@shared/model-selection";
import "./model-selection-menu.css";

type ModelSelectionMenuProps = {
  controller: ModelSelectionController;
  disabled?: boolean;
};

/** 工作台当前翻译模型入口；未单独指定时跟随主控模型，等级叶子一次提交模型与等级。 */
export function ModelSelectionMenu(props: ModelSelectionMenuProps): JSX.Element {
  const { t } = useI18n();
  const explicit_id = props.controller.snapshot.model_selection.agent_batch_translation;
  const selected = read_selected_model(props.controller, "agent_batch_translation");
  const selected_name = selected?.name || selected?.id || t("app.model.selection.unavailable");
  const thinking_label =
    selected === null ? null : t(MODEL_THINKING_LEVEL_LABEL_KEY[selected.thinking_level]);
  const selected_icon = find_model_provider_icon(
    props.controller.snapshot.providers,
    selected?.provider,
  );
  const disabled = Boolean(props.disabled) || props.controller.loading || props.controller.updating;

  return (
    <AppDropdownMenuSub>
      <AppDropdownMenuSubTrigger className="max-w-80" disabled={disabled}>
        <ModelProviderIcon icon={selected_icon} />
        <Tooltip>
          <TooltipTrigger
            render={<span className="min-w-0 max-w-72 truncate">{selected_name}</span>}
          />
          <TooltipContent>
            {thinking_label === null ? selected_name : `${selected_name} · ${thinking_label}`}
          </TooltipContent>
        </Tooltip>
        {thinking_label === null ? null : <span className="shrink-0">· {thinking_label}</span>}
      </AppDropdownMenuSubTrigger>
      <AppDropdownMenuSubContent>
        <ModelUsageOptions
          usage="agent_batch_translation"
          {...props.controller.snapshot}
          value={explicit_id}
          disabled={disabled}
          on_select={props.controller.select_model}
        />
      </AppDropdownMenuSubContent>
    </AppDropdownMenuSub>
  );
}

/** 模型选项只表达模型及可选等级，消费方决定目标用途与提交命令。 */
export function ModelSelectionOptions(props: {
  usage: ModelSelectionTarget;
  models: readonly ModelSelectionMenuOption[];
  providers: readonly ModelSelectionProvider[];
  value: string;
  disabled?: boolean;
  on_select: (change: ModelSelectionInput) => void;
}): JSX.Element {
  const { t } = useI18n();
  const close = useAppDropdownMenuClose();
  const selected = props.models.find((model) => model.id === props.value);
  const disabled = Boolean(props.disabled);

  return (
    <>
      {MODEL_GROUPS.map((group) => {
        const models = props.models.filter((model) => model.group === group);
        const current_category = selected?.group === group;
        return (
          <AppDropdownMenuSub key={group}>
            <AppDropdownMenuSubTrigger
              className="model-selection__option model-selection__group-trigger"
              data-model-usage={props.usage}
              disabled={disabled || models.length === 0}
              aria-current={current_category ? "true" : undefined}
            >
              <span>{t(`app.model.group.${group}`)}</span>
            </AppDropdownMenuSubTrigger>
            <AppDropdownMenuSubContent className="model-selection__model-content">
              {models.map((model) => (
                <AppDropdownMenuSub key={model.id}>
                  <AppDropdownMenuSubTrigger
                    className="model-selection__option"
                    data-model-usage={props.usage}
                    disabled={disabled}
                    aria-current={model.id === props.value ? "true" : undefined}
                    onClick={() => {
                      props.on_select({ model_id: model.id });
                      // 直接选模后通过根菜单的公开入口关闭所有子菜单。
                      close();
                    }}
                  >
                    <ModelProviderIcon
                      icon={find_model_provider_icon(props.providers, model.provider)}
                    />
                    <span className="min-w-0 max-w-72 flex-1 truncate">
                      {model.name || model.id}
                    </span>
                  </AppDropdownMenuSubTrigger>
                  <AppDropdownMenuSubContent className="model-selection__thinking-content">
                    <ThinkingLevelOptions
                      model={model}
                      disabled={disabled}
                      on_select={(thinking_level) =>
                        props.on_select({ model_id: model.id, thinking_level })
                      }
                    />
                  </AppDropdownMenuSubContent>
                </AppDropdownMenuSub>
              ))}
            </AppDropdownMenuSubContent>
          </AppDropdownMenuSub>
        );
      })}
    </>
  );
}

/** 显式模型的等级叶子支持再次激活已选值，用于同时切换目标模型。 */
function ThinkingLevelOptions(props: {
  model: ModelSelectionMenuOption;
  disabled: boolean;
  on_select: (level: ModelThinkingLevel) => void;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <AppDropdownMenuRadioGroup value={props.model.thinking_level}>
      <LevelOptions
        levels={props.model.available_thinking_levels}
        separator={<AppDropdownMenuSeparator />}
        default_hint={t("app.model.thinking_level.default_description")}
        item={(level) => (
          <AppDropdownMenuRadioItem
            value={level}
            disabled={props.disabled}
            onClick={() => props.on_select(level)}
          >
            {t(MODEL_THINKING_LEVEL_LABEL_KEY[level])}
          </AppDropdownMenuRadioItem>
        )}
      />
    </AppDropdownMenuRadioGroup>
  );
}

/** 搜索用途直接选择供应商；可跟随的 LLM 用途另提供跟随项。 */
export function ModelUsageOptions(props: {
  usage: ModelSelectionTarget;
  value: string | null;
  models: readonly ModelSelectionMenuOption[];
  providers: readonly ModelSelectionProvider[];
  search_models: readonly SearchSelectionOption[];
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
}) {
  const { t } = useI18n();
  const { usage, value, on_select } = props;
  if (usage === "agent_search")
    return (
      <>
        {props.search_models.map((model) => (
          <AppDropdownMenuItem
            key={model.id}
            className="model-selection__option"
            data-model-usage="agent_search"
            aria-current={model.id === props.value ? "true" : undefined}
            disabled={props.disabled}
            onClick={() => on_select({ target: usage, model_id: model.id })}
          >
            <ModelProviderIcon icon={model.icon} />
            {model.name}
          </AppDropdownMenuItem>
        ))}
      </>
    );
  return (
    <>
      {usage !== "agent" && (
        <>
          <AppDropdownMenuItem
            className="model-selection__option"
            data-model-usage={usage}
            aria-current={value === null ? "true" : undefined}
            disabled={props.disabled}
            onClick={() => on_select({ target: usage, model_id: null })}
          >
            <Network aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t("app.model.usage.follow")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuSeparator />
        </>
      )}
      <ModelSelectionOptions
        usage={usage}
        models={props.models}
        providers={props.providers}
        disabled={props.disabled}
        value={value ?? ""}
        on_select={(change) => on_select({ target: usage, ...change })}
      />
    </>
  );
}
