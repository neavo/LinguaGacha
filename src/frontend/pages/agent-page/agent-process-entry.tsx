import type { JSX, ReactNode } from "react";
import { ChevronsDownUp, Image, Wrench, type LucideIcon } from "lucide-react";
import type {
  AgentEntryStatus,
  AgentToolEntry,
  AgentContextCompactionEntry as ContextCompactionEntry,
} from "@shared/agent";
import type { AgentSubagentIdentity } from "@shared/agent-subagent";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import {
  useAgentRunOutput,
  useAgentSubagentActivity,
} from "@frontend/app/session/agent/agent-chat-context";
import { useAgentElapsed } from "@frontend/features/agent/agent-elapsed";
import {
  AGENT_STATUS_LABEL_KEYS,
  AGENT_STATUS_TONES,
} from "@frontend/features/agent/agent-round-preview";
import { AgentSubagentAvatar } from "@frontend/features/agent/subagent-persona";
import { SUBAGENT_PERSONA_LABEL_KEYS } from "@frontend/features/agent/subagent-persona-meta";
import { StatusMark } from "@frontend/widgets/status-mark";
import { format_agent_tool_label } from "./agent-tool-label";

/** 压缩使用完整状态句，辅助状态标签复用可见文案。 */
const AGENT_COMPACTION_LABEL_KEYS: Readonly<Record<ContextCompactionEntry["status"], LocaleKey>> =
  Object.freeze({
    running: "agent_page.compaction.running",
    success: "agent_page.compaction.success",
    error: "agent_page.compaction.error",
    stopped: "agent_page.compaction.stopped",
  });

/** 工具行保留原生按钮语义；`subagent` 工具块与普通工具分拆订阅，避免普通工具行随子代理进度重绘。 */
export function AgentToolEntryButton(props: {
  entry: AgentToolEntry;
  on_open: () => void;
  on_open_subagent?: ((subagent: AgentSubagentIdentity) => void) | undefined;
}): JSX.Element {
  if (props.entry.toolName === "subagent" && props.entry.subagent !== undefined) {
    return (
      <AgentSubagentToolEntry
        entry={props.entry}
        subagent={props.entry.subagent}
        on_open={props.on_open}
        on_open_subagent={props.on_open_subagent}
      />
    );
  }
  return <AgentRegularToolEntry entry={props.entry} on_open={props.on_open} />;
}

/** 子代理工具行展示角色头像、本地化名字与当前步骤，点击直达只读子代理视图。 */
function AgentSubagentToolEntry(props: {
  entry: AgentToolEntry;
  subagent: AgentSubagentIdentity;
  on_open: () => void;
  on_open_subagent?: ((subagent: AgentSubagentIdentity) => void) | undefined;
}): JSX.Element {
  const { t } = useI18n();
  const subagent_activity = useAgentSubagentActivity(
    props.entry.status === "running" ? props.subagent.id : undefined,
  );
  const label = t(SUBAGENT_PERSONA_LABEL_KEYS[props.subagent.persona]);
  return (
    <AgentProcessEntry
      leading={<AgentSubagentAvatar persona={props.subagent.persona} size="sm" />}
      label={label}
      status={props.entry.status}
      status_label={t(AGENT_STATUS_LABEL_KEYS[props.entry.status])}
      created_at={props.entry.createdAt}
      ended_at={props.entry.endedAt}
      detail={subagent_activity ?? undefined}
      action={{
        on_click: () =>
          props.on_open_subagent ? props.on_open_subagent(props.subagent) : props.on_open(),
      }}
    />
  );
}

/** 普通工具行订阅归属自身的运行输出尾部，点击弹出工具详情对话框。 */
function AgentRegularToolEntry(props: { entry: AgentToolEntry; on_open: () => void }): JSX.Element {
  const { t } = useI18n();
  const run_output = useAgentRunOutput(props.entry.id);
  const label = format_agent_tool_label(props.entry.toolName, props.entry.input);
  return (
    <AgentProcessEntry
      icon={Wrench}
      label={label}
      status={props.entry.status}
      status_label={t(AGENT_STATUS_LABEL_KEYS[props.entry.status])}
      created_at={props.entry.createdAt}
      ended_at={props.entry.endedAt}
      image_label={props.entry.imageCount > 0 ? t("agent_page.image.title") : undefined}
      detail={run_output?.line}
      action={{ on_click: props.on_open, has_popup: "dialog" }}
    />
  );
}

/** 重试压缩当前上下文，历史失败条目随更新的压缩身份退出恢复入口。 */
export function AgentContextCompactionEntry(props: {
  entry: ContextCompactionEntry;
  latest: boolean; // 时间线提供最近压缩身份的判断，行组件只负责展示与操作。
  compact_available: boolean;
  on_compact: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const status_label = t(AGENT_COMPACTION_LABEL_KEYS[props.entry.status]);
  const retry = props.latest && props.entry.status === "error";
  const label = retry && props.compact_available ? t("agent_page.compaction.retry") : status_label;
  return (
    <AgentProcessEntry
      icon={ChevronsDownUp}
      label={label}
      status={props.entry.status}
      status_label={status_label}
      created_at={props.entry.createdAt}
      announce_status
      action={retry ? { on_click: props.on_compact, disabled: !props.compact_available } : null}
    />
  );
}

/** 两类过程共用骨架与耗时，业务入口提供整行动作及其原生按钮语义。 */
function AgentProcessEntry(props: {
  icon?: LucideIcon;
  leading?: ReactNode;
  label: string;
  status: AgentEntryStatus;
  status_label: string;
  created_at: number | null;
  ended_at?: number | null;
  image_label?: string | undefined;
  detail?: string | undefined; // 运行中的最新输出行，不播报，避免读屏每 500 毫秒朗读
  announce_status?: boolean;
  action: {
    on_click: () => void;
    disabled?: boolean;
    has_popup?: "dialog";
  } | null;
}): JSX.Element {
  const Icon = props.icon;
  const action_label =
    props.image_label === undefined ? props.label : `${props.label} · ${props.image_label}`;
  const content = (
    <>
      {props.leading ? (
        <span className="agent-process-entry__avatar" aria-hidden="true">
          {props.leading}
        </span>
      ) : Icon ? (
        <Icon className="agent-process-entry__icon" aria-hidden="true" />
      ) : null}
      <span className="agent-process-entry__content">
        <span
          className="agent-process-entry__label"
          role={props.announce_status ? "status" : undefined}
        >
          {props.label}
        </span>
        {props.image_label === undefined ? null : (
          <span className="agent-process-entry__image-marker" aria-hidden="true">
            {" · "}
            <Image />
          </span>
        )}
        {props.created_at !== null && (props.status === "running" || props.ended_at != null) ? (
          <AgentProcessElapsed
            created_at={props.created_at}
            running={props.status === "running"}
            ended_at={props.ended_at ?? undefined}
          />
        ) : null}
        {props.status === "running" && props.detail ? (
          <span className="agent-process-entry__detail"> · {props.detail}</span>
        ) : null}
      </span>
      <StatusMark tone={AGENT_STATUS_TONES[props.status]} label={props.status_label} />
    </>
  );
  return props.action === null ? (
    <div className="agent-process-entry">{content}</div>
  ) : (
    <button
      type="button"
      className="agent-process-entry agent-process-entry--interactive"
      aria-label={action_label}
      aria-haspopup={props.action.has_popup}
      disabled={props.action.disabled}
      onClick={props.action.on_click}
    >
      {content}
    </button>
  );
}

/** 独立订阅时钟，将每秒重绘限制在耗时文本内。 */
function AgentProcessElapsed(props: {
  created_at: number;
  running: boolean;
  ended_at: number | undefined;
}): JSX.Element {
  const duration = useAgentElapsed(props.created_at, props.running, props.ended_at);
  return <span className="agent-process-entry__elapsed"> · {duration}</span>;
}
