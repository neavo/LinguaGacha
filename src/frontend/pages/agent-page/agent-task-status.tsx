import "@frontend/widgets/status-mark.css";
import type { JSX } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { BatchTaskSummary } from "@frontend/features/batch-task/batch-task-summary";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import "./agent-task-status.css";

/**
 * 渲染对话页状态位：批量任务活跃时由摘要卡片占位，空闲时展示单行 `doing` 及完整文本提示。
 */
export function AgentTaskStatus(props: {
  doing: string | null;
  running: boolean;
}): JSX.Element | null {
  const { t } = useI18n();
  const { summary, metrics, open_task_detail_sheet } = useBatchTaskSession();

  if (metrics.kind === null) {
    if (props.doing === null) return null;
    const mark_class_name = props.running
      ? "status-mark agent-status-mark--running status-mark--pulse"
      : "status-mark"; // 运行中启用主色脉冲灯，停止后回落为默认中性圆点。

    // 直接附着在 `.agent-doing` 根节点，保持桌宠平台选择器稳定，并始终通过提示展示完整文本。
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <div className="agent-doing" role="status">
              <span className={mark_class_name} aria-hidden="true" />
              <span className="agent-doing__label">{t("agent_page.doing.current")}</span>
              <span className="agent-doing__text">{props.doing}</span>
            </div>
          }
        />
        <TooltipContent>{props.doing}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <BatchTaskSummary
      class_name="agent-translation-status"
      variant="card"
      open_tooltip_on_start={false}
      display={summary}
      completion_percent={metrics.completion_percent}
      on_open={open_task_detail_sheet}
    />
  );
}
