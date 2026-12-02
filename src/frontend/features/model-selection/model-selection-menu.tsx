import { LevelOptions } from "./level-options";
import { type JSX } from "react";
import { Boxes, Circle, CircleCheck } from "lucide-react";

import { MODEL_GROUPS, type ModelThinkingLevel } from "@domain/model";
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
import { MODEL_THINKING_LEVEL_LABEL_KEY, MODEL_GROUP_TITLE_KEY } from "./model-selection-meta";
import type { ModelSelectionInput, ModelSelectionOption } from "@shared/model-selection";

type ModelSelectionMenuProps = {
  controller: ModelSelectionController;
  disabled?: boolean;
};

/** 跟随主控模型菜单项，供工作台、AGENT 子模型与模型管理页共用。 */
export function ModelSelectionFollowItem(props: {
  selected: boolean;
  disabled?: boolean;
  on_select: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const FollowIcon = props.selected ? CircleCheck : Circle;
  return (
    <AppDropdownMenuItem
      aria-current={props.selected ? "true" : undefined}
      disabled={props.disabled}
      onClick={props.on_select}
    >
      <FollowIcon aria-hidden="true" />
      {t("app.model.usage.follow")}
    </AppDropdownMenuItem>
  );
}

/** 工作台当前翻译模型入口；未单独指定时跟随主控模型，等级叶子一次提交模型与等级。 */
export function ModelSelectionMenu(props: ModelSelectionMenuProps): JSX.Element {
  const { t } = useI18n();
  const explicit_id = props.controller.snapshot.model_selection.agent_batch_translation;
  const selected = read_selected_model(props.controller, "agent_batch_translation");
  const selected_name = selected?.name || selected?.id || t("app.model.selection.unavailable");
  const thinking_label =
    selected === null ? null : t(MODEL_THINKING_LEVEL_LABEL_KEY[selected.thinking_level]);
  const disabled = Boolean(props.disabled) || props.controller.loading || props.controller.updating;

  return (
    <AppDropdownMenuSub>
      <AppDropdownMenuSubTrigger className="max-w-80" disabled={disabled}>
        <Boxes aria-hidden="true" />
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
        <ModelSelectionFollowItem
          selected={explicit_id === null}
          disabled={disabled}
          on_select={() => {
            void props.controller.select_model({
              target: "agent_batch_translation",
              model_id: null,
            });
          }}
        />
        <AppDropdownMenuSeparator />
        <ModelSelectionOptions
          models={props.controller.snapshot.models}
          value={explicit_id ?? ""}
          disabled={disabled}
          on_select={(change) => {
            void props.controller.select_model({ target: "agent_batch_translation", ...change });
          }}
        />
      </AppDropdownMenuSubContent>
    </AppDropdownMenuSub>
  );
}

/** 模型选项只表达模型及可选等级，消费方决定目标用途与提交命令。 */
export function ModelSelectionOptions(props: {
  models: readonly (Pick<ModelSelectionOption, "id" | "name" | "group"> | ModelSelectionOption)[];
  value: string;
  disabled?: boolean;
  on_select: (change: ModelSelectionInput) => void;
}): JSX.Element {
  const { t } = useI18n();
  const close = useAppDropdownMenuClose();
  const selected_id = props.value;
  const selected = props.models.find((model) => model.id === selected_id);
  const disabled = Boolean(props.disabled);

  return (
    <>
      {MODEL_GROUPS.map((group) => {
        const models = props.models.filter((model) => model.group === group);
        const current_category = selected?.group === group;
        const CategoryIcon = current_category ? CircleCheck : Circle;
        return (
          <AppDropdownMenuSub key={group}>
            <AppDropdownMenuSubTrigger
              disabled={disabled || models.length === 0}
              aria-current={current_category ? "true" : undefined}
            >
              <CategoryIcon aria-hidden="true" />
              <span>{t(MODEL_GROUP_TITLE_KEY[group])}</span>
            </AppDropdownMenuSubTrigger>
            <AppDropdownMenuSubContent>
              {models.map((model) => {
                const ModelIcon = model.id === selected_id ? CircleCheck : Circle;
                const label = (
                  <>
                    <ModelIcon aria-hidden="true" />
                    <span className="max-w-72 truncate">{model.name || model.id}</span>
                  </>
                );
                // 模型管理页只提供模型身份；任务入口还提供可直接提交的思考等级。
                if (!("thinking_level" in model)) {
                  return (
                    <AppDropdownMenuItem
                      key={model.id}
                      disabled={disabled}
                      aria-current={model.id === selected_id ? "true" : undefined}
                      onClick={() => props.on_select({ model_id: model.id })}
                    >
                      {label}
                    </AppDropdownMenuItem>
                  );
                }
                return (
                  <AppDropdownMenuSub key={model.id}>
                    <AppDropdownMenuSubTrigger
                      disabled={disabled}
                      aria-current={model.id === selected_id ? "true" : undefined}
                      onClick={() => {
                        props.on_select({ model_id: model.id });
                        // 直接选模后通过根菜单的公开入口关闭所有子菜单。
                        close();
                      }}
                    >
                      {label}
                    </AppDropdownMenuSubTrigger>
                    <AppDropdownMenuSubContent>
                      <ThinkingLevelOptions
                        model={model}
                        disabled={disabled}
                        on_select={(thinking_level) =>
                          props.on_select({ model_id: model.id, thinking_level })
                        }
                      />
                    </AppDropdownMenuSubContent>
                  </AppDropdownMenuSub>
                );
              })}
            </AppDropdownMenuSubContent>
          </AppDropdownMenuSub>
        );
      })}
    </>
  );
}

/** 显式模型的等级叶子支持再次激活已选值，用于同时切换目标模型。 */
function ThinkingLevelOptions(props: {
  model: ModelSelectionOption;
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
