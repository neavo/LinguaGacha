import type { JSX } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { BatchTaskSummary } from "@frontend/features/batch-task/batch-task-summary";
import { StatusMark } from "@frontend/widgets/status-mark";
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

    // 直接附着在 `.agent-doing` 根节点，保持桌宠平台选择器稳定，并始终通过提示展示完整文本。
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <div className="agent-doing" role="status">
              <StatusMark tone={props.running ? "running" : "muted"} />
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
