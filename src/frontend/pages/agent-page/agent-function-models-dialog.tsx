import { useState, type JSX } from "react";
import { ChevronDown, Network } from "lucide-react";
import { MODEL_SELECTION_TARGETS, type ModelSelectionTarget } from "@domain/model";
import type { ModelSelectionChange, ModelSelectionInput } from "@shared/model-selection";
import { useI18n } from "@frontend/app/locale/locale-context";
import { ModelUsageOptions } from "@frontend/features/model-selection/model-selection-menu";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  MODEL_THINKING_LEVEL_LABEL_KEY,
} from "@frontend/features/model-selection/model-selection-meta";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { AppButton } from "@frontend/widgets/app-button";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { SettingsList } from "@frontend/widgets/settings-list/settings-list";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";

/** 选择值由页面控制器拥有，弹窗只管理菜单；主控确认仍由会话处理。 */
export function AgentFunctionModelsDialog(props: {
  open: boolean;
  on_close: () => void;
  locked: boolean;
  controller: ModelSelectionController;
  on_agent_model_select: (change: ModelSelectionInput) => boolean;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <AppPageDialog
      open={props.open}
      onClose={props.on_close}
      size="lg"
      bodyClassName="overflow-hidden p-0"
    >
      <SettingsList>
        {MODEL_SELECTION_TARGETS.map((target) => (
          <SettingCardRow
            key={target}
            variant="group"
            action_width="content"
            title={t(`app.model.usage.${target}`)}
            description={t(`app.model.usage.${target}_description`)}
            action={
              <FunctionModelMenu
                controller={props.controller}
                target={target}
                disabled={props.locked}
                on_select={(change) => {
                  if (change.target === "agent") {
                    const { target: _target, ...input } = change;
                    if (props.on_agent_model_select(input)) props.on_close();
                  } else {
                    void props.controller.select_model(change);
                  }
                }}
              />
            }
          />
        ))}
      </SettingsList>
    </AppPageDialog>
  );
}

/** 复用模型与等级菜单。跟随项只提交用途选择。 */
function FunctionModelMenu(props: {
  controller: ModelSelectionController;
  target: ModelSelectionTarget;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [open, set_open] = useState(false);
  const disabled = props.disabled || props.controller.loading || props.controller.updating;
  if (disabled && open) set_open(false);
  const { target } = props;
  const id = props.controller.snapshot.model_selection[target];
  const snapshot = props.controller.snapshot;
  const options = target === "agent_search" ? snapshot.search_models : snapshot.models;
  const model = options.find((item) => item.id === id);
  const icon =
    model && "icon" in model
      ? model.icon
      : find_model_provider_icon(snapshot.providers, model?.provider);
  const name =
    id === null
      ? t("app.model.usage.follow")
      : model?.name || model?.id || t("app.model.selection.unavailable");
  return (
    <AppDropdownMenu open={open} onOpenChange={set_open}>
      <AppDropdownMenuTrigger
        render={
          <AppButton
            variant="outline"
            size="sm"
            disabled={disabled}
            className="agent-function-models__select gap-2 border-input bg-popover text-foreground dark:bg-popover"
          >
            {id === null ? <Network aria-hidden="true" /> : <ModelProviderIcon icon={icon} />}
            <span className="agent-function-models__name">{name}</span>
            {!model || !("thinking_level" in model) ? null : (
              <span>· {t(MODEL_THINKING_LEVEL_LABEL_KEY[model.thinking_level])}</span>
            )}
            <ChevronDown aria-hidden="true" />
          </AppButton>
        }
      />
      <AppDropdownMenuContent align="end" matchTriggerWidth={false}>
        <ModelUsageOptions
          {...snapshot}
          usage={target}
          value={id}
          disabled={disabled}
          on_select={props.on_select}
        />
      </AppDropdownMenuContent>
    </AppDropdownMenu>
  );
}
