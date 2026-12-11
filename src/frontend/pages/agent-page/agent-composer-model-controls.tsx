import { MODEL_SELECTION_TARGETS, type ModelSelectionTarget } from "@domain/model";
import { type ModelAgentLimits, AGENT_COMPACTION_RESERVE_TOKENS } from "@domain/model-agent";
import { Fragment, type JSX, useState } from "react";
import { Network, ChevronDown } from "lucide-react";
import type { ModelSelectionInput, ModelSelectionSnapshot } from "@shared/model-selection";
import type { AgentUsageSnapshot } from "@shared/agent";

import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import { ModelSelectionOptions } from "@frontend/features/model-selection/model-selection-menu";
import { ModelProviderIcon } from "@frontend/features/model-selection/model-provider-icon";
import {
  find_model_provider_icon,
  format_model_selection_tooltip,
  get_usage_empty_label_key,
  MODEL_THINKING_LEVEL_LABEL_KEY,
} from "@frontend/features/model-selection/model-selection-meta";
import {
  read_selected_model,
  type ModelSelectionController,
} from "@frontend/features/model-selection/use-model-selection";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipTarget } from "@frontend/widgets/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuTrigger,
} from "@frontend/widgets/app-dropdown-menu";

import { AgentFunctionModelsDialog } from "./agent-function-models-dialog";

/** 输入底栏的模型选择、上下文用量和思考等级共用一个配置控制器。 */
export function AgentComposerModelControls(props: {
  locked?: boolean;
  controller: ModelSelectionController;
  context_tokens: number | null;
  context_limits: ModelAgentLimits | null;
  usage: AgentUsageSnapshot;
  on_agent_model_select: (change: ModelSelectionInput) => boolean;
}): JSX.Element {
  const { t } = useI18n();
  // 菜单 Portal 位于输入区之外，随底部交互锁关闭并释放菜单状态。
  const [model_menu_open, set_model_menu_open] = useState(false);
  if (props.locked && model_menu_open) set_model_menu_open(false);
  const [functions_open, set_functions_open] = useState(false);
  const model_controls_disabled =
    props.locked === true || props.controller.loading || props.controller.updating; // 运行锁定或加载保存期间禁止切换模型
  const selected_model = read_selected_model(props.controller, "agent");
  const selected_thinking_level =
    selected_model === null
      ? null
      : (props.controller.agent_thinking_level ?? selected_model.thinking_level); // 已有对话独立持有主控思考等级
  const selected_model_name = selected_model?.model_id || t("app.model.selection.unavailable");
  const selected_model_icon = find_model_provider_icon(
    props.controller.snapshot.providers,
    selected_model?.provider_id,
  );
  const selected_thinking_label =
    selected_thinking_level === null
      ? null
      : t(MODEL_THINKING_LEVEL_LABEL_KEY[selected_thinking_level]);
  const model_selection_label = t("app.model.selection.label");
  const model_selection_aria_label = `${model_selection_label}: ${selected_model_name}${selected_thinking_label === null ? "" : ` · ${selected_thinking_label}`}`;
  const limits = props.context_limits ?? selected_model?.agent_limits; // 已有会话使用实际容量，选择变化只影响下一次模型操作
  const context_usage =
    limits === undefined
      ? null
      : format_context_usage({
          tokens: props.context_tokens,
          contextWindow: limits.context_window,
          maxTokens: limits.max_output_tokens,
        });
  const main_button_aria_label =
    context_usage === null
      ? model_selection_aria_label
      : `${model_selection_aria_label} · ${context_usage.percent}`;
  // 累计输入口径含缓存读取与写入，与缓存命中率分母一致。
  const total_input_tokens = props.usage.input + props.usage.cacheRead + props.usage.cacheWrite;

  return (
    <>
      <AppDropdownMenu open={model_menu_open} onOpenChange={set_model_menu_open}>
        <Tooltip disabled={model_menu_open}>
          <TooltipTrigger
            render={
              <TooltipTarget>
                <AppDropdownMenuTrigger
                  render={
                    <AppButton
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="agent-composer__model-trigger"
                      disabled={model_controls_disabled}
                      aria-label={main_button_aria_label}
                    >
                      <ModelProviderIcon icon={selected_model_icon} />
                      <span className="agent-composer__model-name">{selected_model_name}</span>
                      {selected_thinking_label === null ? null : (
                        <>
                          <span
                            className="agent-composer__model-context-separator"
                            aria-hidden="true"
                          >
                            ·
                          </span>
                          <span className="agent-composer__model-thinking">
                            {selected_thinking_label}
                          </span>
                        </>
                      )}
                      {context_usage !== null ? (
                        <>
                          <span
                            className="agent-composer__model-context-separator"
                            aria-hidden="true"
                          >
                            ·
                          </span>
                          <span
                            className="agent-composer__model-context"
                            data-tone={context_usage.tone}
                          >
                            {context_usage.percent}
                          </span>
                        </>
                      ) : null}
                      <ChevronDown aria-hidden="true" />
                    </AppButton>
                  }
                />
              </TooltipTarget>
            }
          />
          <TooltipContent>
            <div className="grid grid-cols-[auto_auto] gap-x-8 gap-y-0.5 tabular-nums">
              <span>{t("agent_page.usage.input")}</span>
              <span className="text-right">{format_usage_tokens(total_input_tokens)}</span>
              <span>{t("agent_page.usage.output")}</span>
              <span className="text-right">{format_usage_tokens(props.usage.output)}</span>
              <span>{t("agent_page.usage.cache_hit_rate")}</span>
              <span className="text-right">{format_cache_hit_rate(props.usage)}</span>
              <span>
                {t(
                  context_usage?.warning
                    ? "agent_page.context_usage_warning"
                    : "agent_page.usage.context_window",
                )}
              </span>
              <span className="text-right">
                {context_usage === null ? "0K/0K" : `${context_usage.used}/${context_usage.total}`}
              </span>
            </div>
          </TooltipContent>
        </Tooltip>
        <AppDropdownMenuContent align="start" matchTriggerWidth={false}>
          <ModelSelectionOptions
            usage="agent"
            models={props.controller.snapshot.models}
            providers={props.controller.snapshot.providers}
            value={props.controller.snapshot.model_selection.agent}
            selected_thinking_level={selected_thinking_level ?? undefined}
            on_select={props.on_agent_model_select}
            disabled={model_controls_disabled}
          />
        </AppDropdownMenuContent>
      </AppDropdownMenu>
      <Tooltip disabled={functions_open}>
        <TooltipTrigger
          render={
            <TooltipTarget>
              <AppButton
                type="button"
                size="sm"
                variant="ghost"
                className="agent-composer__model-trigger"
                disabled={model_controls_disabled}
                onClick={() => set_functions_open(true)}
              >
                <Network aria-hidden="true" />
                {t("agent_page.function_models.title")}
              </AppButton>
            </TooltipTarget>
          }
        />
        {/* 解除默认 320px 折行上限，保持各槽位摘要单行对齐展示。 */}
        <TooltipContent className="max-w-none whitespace-nowrap">
          <div className="agent-function-models__tooltip">
            {MODEL_SELECTION_TARGETS.map((usage) => (
              <Fragment key={usage}>
                <span>{t(`app.model.usage.${usage}`)}</span>
                <span>
                  {format_usage_tooltip_name(
                    props.controller.snapshot,
                    usage,
                    t,
                    props.controller.agent_thinking_level,
                  )}
                </span>
              </Fragment>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
      <AgentFunctionModelsDialog
        open={functions_open}
        on_close={() => set_functions_open(false)}
        locked={props.locked === true}
        controller={props.controller}
        on_agent_model_select={props.on_agent_model_select}
      />
    </>
  );
}

/** 格式化单个用途槽在功能模型悬浮提示中的展示名称（区分跟随、搜索与 LLM 供应商消歧）。 */
function format_usage_tooltip_name(
  snapshot: ModelSelectionSnapshot,
  usage: ModelSelectionTarget,
  t: (key: LocaleKey) => string,
  agent_thinking_level?: ModelSelectionController["agent_thinking_level"],
): string {
  const id = snapshot.model_selection[usage];
  if (id === null) {
    return t(get_usage_empty_label_key(usage));
  }
  if (usage === "agent_search") {
    return (
      snapshot.search_models.find((item) => item.id === id)?.name ||
      t("app.model.selection.unavailable")
    );
  }
  const found = snapshot.models.find((item) => item.id === id);
  if (!found) return t("app.model.selection.unavailable");
  const thinking_level =
    usage === "agent" ? (agent_thinking_level ?? found.thinking_level) : found.thinking_level; // 仅主控采用对话独立思考等级
  return format_model_selection_tooltip(found, t(MODEL_THINKING_LEVEL_LABEL_KEY[thinking_level]));
}

/** 一次生成上下文百分比、详情与色阶，避免组件分别重复派生。 */
function format_context_usage(usage: {
  tokens: number | null;
  contextWindow: number;
  maxTokens: number;
}): {
  percent: string;
  used: string;
  total: string;
  tone: "default" | "warning";
  warning: boolean;
} {
  const percent = ((usage.tokens ?? 0) / usage.contextWindow) * 100;
  // 预警到自动压缩之间保留一份最大输出预算。
  const warning =
    usage.tokens !== null &&
    usage.tokens >= usage.contextWindow - usage.maxTokens - AGENT_COMPACTION_RESERVE_TOKENS;
  return {
    percent: `${percent.toFixed(1)}%`,
    used: format_context_tokens(usage.tokens ?? 0),
    total: format_context_tokens(usage.contextWindow),
    tone: warning ? "warning" : "default",
    warning,
  };
}

/** 鼠标提示中的上下文详情固定以整数 K 展示。 */
function format_context_tokens(tokens: number): string {
  return `${Math.round(tokens / 1_000).toString()}K`;
}

/** 累计输入输出按数量选择 K 或 M，保留两位小数并省略整值的小数部分。 */
function format_usage_tokens(tokens: number): string {
  if (tokens < 1_000) return tokens.toString();
  const unit = tokens < 1_000_000 ? 1_000 : 1_000_000;
  return `${(tokens / unit).toFixed(2).replace(/\.00$/, "")}${unit === 1_000 ? "K" : "M"}`;
}

/** 缓存读取占全部输入的比例，缓存写入也计入分母。 */
function format_cache_hit_rate(usage: AgentUsageSnapshot): string {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  return `${(input === 0 ? 0 : (usage.cacheRead / input) * 100).toFixed(2)}%`;
}
