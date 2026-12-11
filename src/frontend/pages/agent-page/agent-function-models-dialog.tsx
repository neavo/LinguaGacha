import { useState, type JSX } from "react";
import { ChevronDown } from "lucide-react";
import { MODEL_SELECTION_TARGETS, type ModelSelectionTarget } from "@domain/model";
import type { ModelSelectionChange, ModelSelectionInput } from "@shared/model-selection";
import { useI18n } from "@frontend/app/locale/locale-context";
import { ModelUsageOptions } from "@frontend/features/model-selection/model-selection-menu";
import {
  ModelProviderIcon,
  ModelUsageEmptyIcon,
} from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  get_usage_empty_label_key,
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
                  // 主控切换如需会话确认，先关闭功能模型弹窗让出模态焦点。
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

/** 渲染单个功能用途的选模下拉按钮与菜单；跟随项不附带思考等级，只提交用途选择。 */
function FunctionModelMenu(props: {
  controller: ModelSelectionController;
  target: ModelSelectionTarget;
  disabled: boolean;
  on_select: (change: ModelSelectionChange) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [open, set_open] = useState(false);
  const disabled = props.disabled || props.controller.loading || props.controller.updating;
  if (disabled && open) set_open(false); // 锁定或加载期间同步收起已打开的 Portal 菜单
  const { target } = props;
  const snapshot = props.controller.snapshot;
  const id = snapshot.model_selection[target];
  // 按用途分流解析当前选中项：搜索用途查内置搜索供应商，LLM 用途查模型摘要与供应商图标。
  const search_model =
    target === "agent_search" ? snapshot.search_models.find((item) => item.id === id) : undefined;
  const llm_model =
    target === "agent_search" ? undefined : snapshot.models.find((item) => item.id === id);
  const thinking_level =
    llm_model === undefined
      ? undefined
      : target === "agent"
        ? (props.controller.agent_thinking_level ?? llm_model.thinking_level)
        : llm_model.thinking_level; // 仅主控采用对话独立思考等级，子用途维持全局设置
  const icon = search_model
    ? search_model.icon
    : find_model_provider_icon(snapshot.providers, llm_model?.provider_id);
  const name =
    id === null
      ? t(get_usage_empty_label_key(target))
      : (search_model?.name ?? llm_model?.model_id ?? t("app.model.selection.unavailable"));
  return (
    <AppDropdownMenu open={open} onOpenChange={set_open}>
      <AppDropdownMenuTrigger
        render={
          <AppButton
            variant="outline"
            size="sm"
            disabled={disabled}
            className="gap-2 border-input bg-popover text-foreground dark:bg-popover"
          >
            {id === null ? (
              <ModelUsageEmptyIcon usage={target} />
            ) : (
              <ModelProviderIcon icon={icon} />
            )}
            <span className="agent-function-models__name">{name}</span>
            {thinking_level === undefined ? null : (
              <span>· {t(MODEL_THINKING_LEVEL_LABEL_KEY[thinking_level])}</span>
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
          selected_thinking_level={target === "agent" ? thinking_level : undefined}
          disabled={disabled}
          on_select={props.on_select}
        />
      </AppDropdownMenuContent>
    </AppDropdownMenu>
  );
}
