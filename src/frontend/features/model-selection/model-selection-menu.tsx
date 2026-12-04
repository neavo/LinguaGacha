import type { JSX } from "react";
import { Network } from "lucide-react";

import { MODEL_GROUPS, type ModelSelectionTarget, type ModelThinkingLevel } from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import {
  AppDropdownMenuGroup,
  AppDropdownMenuItem,
  AppDropdownMenuLabel,
  AppDropdownMenuRadioGroup,
  AppDropdownMenuRadioItem,
  AppDropdownMenuSeparator,
  AppDropdownMenuSub,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
} from "@frontend/widgets/app-dropdown-menu";
import { useAppDropdownMenuClose } from "@frontend/widgets/app-dropdown-menu-context";
import { LevelOptions } from "./level-options";
import { read_selected_model, type ModelSelectionController } from "./use-model-selection";
import {
  find_model_provider_icon,
  format_model_selection_tooltip,
  MODEL_THINKING_LEVEL_LABEL_KEY,
  type ModelSelectionMenuOption,
} from "./model-selection-meta";
import { ModelProviderIcon } from "./model-provider-icon";
import type {
  ModelSelectionChange,
  ModelSelectionInput,
  ModelSelectionProvider,
  SearchSelectionOption,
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
  const selected_name = selected?.model_id || t("app.model.selection.unavailable");
  const thinking_label =
    selected === null ? null : t(MODEL_THINKING_LEVEL_LABEL_KEY[selected.thinking_level]);
  const selected_icon = find_model_provider_icon(
    props.controller.snapshot.providers,
    selected?.provider_id,
  );
  const tooltip_text =
    selected === null ? selected_name : format_model_selection_tooltip(selected, thinking_label);
  const disabled = Boolean(props.disabled) || props.controller.loading || props.controller.updating;

  return (
    <AppDropdownMenuSub>
      <AppDropdownMenuSubTrigger className="max-w-80" disabled={disabled}>
        <ModelProviderIcon icon={selected_icon} />
        <Tooltip>
          <TooltipTrigger
            render={<span className="min-w-0 max-w-72 truncate">{selected_name}</span>}
          />
          <TooltipContent>{tooltip_text}</TooltipContent>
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

/** 严格 3 级选模菜单：第 1 级为供应商（按预设 / 我的分段标题隔开），第 2 级为模型，第 3 级为思考等级。 */
export function ModelSelectionOptions(props: {
  usage: ModelSelectionTarget;
  models: readonly ModelSelectionMenuOption[];
  providers: readonly ModelSelectionProvider[];
  value: string;
  initial_open_provider_id?: string | undefined; // 拖入多模型供应商时默认展开对应二级菜单
  disabled?: boolean;
  on_select: (change: ModelSelectionInput) => void;
}): JSX.Element {
  const { t } = useI18n();
  const close = useAppDropdownMenuClose();
  const selected = props.models.find((model) => model.id === props.value);
  const disabled = Boolean(props.disabled);

  // 按供应商实例聚合模型，并按预设 / 我的分组顺序仅保留有模型的供应商。
  const models_by_provider = new Map<string, ModelSelectionMenuOption[]>();
  for (const model of props.models) {
    const list = models_by_provider.get(model.provider_id);
    if (list) list.push(model);
    else models_by_provider.set(model.provider_id, [model]);
  }

  const sections = MODEL_GROUPS.map((group) => ({
    group,
    entries: props.providers.flatMap((provider) => {
      if (provider.group !== group) return [];
      const provider_models = models_by_provider.get(provider.id);
      return provider_models && provider_models.length > 0
        ? [{ provider, models: provider_models }]
        : [];
    }),
  })).filter((section) => section.entries.length > 0);

  return (
    <>
      {sections.map((section, section_index) => (
        <AppDropdownMenuGroup
          key={section.group}
          className={section_index > 0 ? "mt-1" : undefined}
        >
          <AppDropdownMenuLabel>{t(`app.model.group.${section.group}`)}</AppDropdownMenuLabel>
          {section.entries.map(({ provider, models: provider_models }) => {
            const is_current_provider = selected?.provider_id === provider.id;
            return (
              <AppDropdownMenuSub
                key={provider.id}
                defaultOpen={props.initial_open_provider_id === provider.id}
              >
                <AppDropdownMenuSubTrigger
                  className="model-selection__option model-selection__group-trigger"
                  data-model-usage={props.usage}
                  disabled={disabled}
                  aria-current={is_current_provider ? "true" : undefined}
                >
                  <ModelProviderIcon icon={provider.icon} />
                  <span className="min-w-0 max-w-60 flex-1 truncate">{provider.name}</span>
                </AppDropdownMenuSubTrigger>
                <AppDropdownMenuSubContent className="model-selection__model-content">
                  {provider_models.map((model) => (
                    <AppDropdownMenuSub key={model.id}>
                      <AppDropdownMenuSubTrigger
                        className="model-selection__option"
                        data-model-usage={props.usage}
                        disabled={disabled}
                        aria-current={model.id === props.value ? "true" : undefined}
                        onClick={() => {
                          props.on_select({ entry_id: model.id });
                          // 直接选模后通过根菜单的公开入口关闭所有子菜单。
                          close();
                        }}
                      >
                        <span className="min-w-0 max-w-72 flex-1 truncate">{model.model_id}</span>
                      </AppDropdownMenuSubTrigger>
                      <AppDropdownMenuSubContent className="model-selection__thinking-content">
                        <ThinkingLevelOptions
                          model={model}
                          disabled={disabled}
                          on_select={(thinking_level) =>
                            props.on_select({ entry_id: model.id, thinking_level })
                          }
                        />
                      </AppDropdownMenuSubContent>
                    </AppDropdownMenuSub>
                  ))}
                </AppDropdownMenuSubContent>
              </AppDropdownMenuSub>
            );
          })}
        </AppDropdownMenuGroup>
      ))}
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
  initial_open_provider_id?: string | undefined; // 拖入多模型供应商时默认展开对应二级菜单
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
}): JSX.Element {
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
            onClick={() => on_select({ target: usage, entry_id: model.id })}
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
            onClick={() => on_select({ target: usage, entry_id: null })}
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
        initial_open_provider_id={props.initial_open_provider_id}
        disabled={props.disabled}
        value={value ?? ""}
        on_select={(change) => on_select({ target: usage, ...change })}
      />
    </>
  );
}
