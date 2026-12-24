import { type JSX, memo, useState, useSyncExternalStore } from "react";
import type { useAgentViewport } from "./agent-scroll";
import type { AgentSkillSnapshot } from "@shared/agent";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useTimelineEntry } from "@frontend/app/session/agent/agent-chat-context";
import type { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { AgentToolEntryButton } from "./agent-process-entry";
import { AgentRoundFooter } from "./agent-round-footer";
import {
  AgentAssistantMessage,
  AgentMessageActions,
  AgentMessageFrame,
  AgentUserMessage,
} from "./agent-timeline";
import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";
import type { AgentSubagentSession } from "./use-agent-subagent";

/** 只读子会话复用主对话的条目与工具弹窗，滚动位置和工具选择独立保存。 */
export function AgentSubagentViewport(props: {
  session: AgentSubagentSession;
  skills: readonly AgentSkillSnapshot[];
  viewport: ReturnType<typeof useAgentViewport>;
}): JSX.Element {
  const { session, viewport } = props;
  const { timeline } = session.store;
  const [selected_tool_id, set_selected_tool_id] = useState<string | null>(null); // 当前打开只读详情弹窗的子工具条目 ID

  const { entryIds, roundIds } = useSyncExternalStore(
    timeline.subscribe,
    timeline.read,
    timeline.read,
  );
  const round_entry = useTimelineEntry(timeline, roundIds[0] ?? null); // 唯一委派轮次条目，驱动末尾回合状态与均速
  const selected_entry = useTimelineEntry(timeline, selected_tool_id);
  const selected_tool = selected_entry?.kind === "tool_call" ? selected_entry : null; // 仅打开仍存在的工具条目详情

  return (
    <>
      {session.load_state !== "ready" ? (
        <div className="agent-subagent-view__state">
          <AppContentState status={session.load_state} on_retry={session.retry} />
        </div>
      ) : (
        <section
          ref={viewport.conversation_ref}
          className="agent-page__conversation"
          data-following={viewport.following || undefined}
          onScroll={(event) => viewport.handle_scroll(event.currentTarget)}
        >
          <div ref={viewport.content_ref} className="agent-page__conversation-content">
            <div className="agent-page__messages">
              {entryIds.map((entryId) => (
                <SubagentEntryRow
                  key={entryId}
                  timeline={timeline}
                  entryId={entryId}
                  skills={props.skills}
                  follow_reset_revision={viewport.reset_revision}
                  on_open_tool={set_selected_tool_id}
                />
              ))}
              {round_entry?.kind === "user_message" && round_entry.delivery === "round" ? (
                <AgentRoundFooter user={round_entry} speed_source={session.store} />
              ) : null}
            </div>
          </div>
        </section>
      )}

      {selected_tool === null ? null : (
        <AgentToolDetailDialog
          entry={selected_tool}
          subagent_id={session.id}
          on_close={() => set_selected_tool_id(null)}
        />
      )}
    </>
  );
}

/** 渲染子代理只读时间线中的单条记录（委派指令、工具行或助手正文），并复用复制操作。 */
const SubagentEntryRow = memo(function SubagentEntryRow(props: {
  timeline: AgentTimelineStore;
  entryId: string;
  skills: readonly AgentSkillSnapshot[];
  follow_reset_revision: number;
  on_open_tool: (id: string) => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const entry = useTimelineEntry(props.timeline, props.entryId);
  if (entry === undefined) return null;
  if (entry.kind === "user_message") {
    return (
      <AgentMessageFrame role="user" actions={<AgentMessageActions entry={entry} t={t} />}>
        <AgentUserMessage text={entry.text} skills={props.skills} />
      </AgentMessageFrame>
    );
  }
  if (entry.kind === "tool_call") {
    return <AgentToolEntryButton entry={entry} on_open={() => props.on_open_tool(entry.id)} />;
  }
  if (entry.kind === "assistant_message") {
    const can_copy =
      entry.status !== "running" &&
      entry.parts.some((part) => part.kind === "text" && part.text.trim() !== "");
    return (
      <AgentMessageFrame
        role="assistant"
        actions={can_copy ? <AgentMessageActions entry={entry} t={t} /> : null}
      >
        <AgentAssistantMessage
          entry={entry}
          t={t}
          follow_reset_revision={props.follow_reset_revision}
        />
      </AgentMessageFrame>
    );
  }
  return null;
});
