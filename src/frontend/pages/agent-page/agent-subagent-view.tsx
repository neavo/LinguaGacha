import {
  type JSX,
  type RefObject,
  memo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { AgentSkillSnapshot } from "@shared/agent";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useAgentControls } from "@frontend/app/session/agent/agent-chat-context";
import type { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { AgentToolEntryButton } from "./agent-process-entry";
import { AgentRoundFooter, AgentRoundSpeed } from "./agent-round-footer";
import {
  AgentAssistantMessage,
  AgentMessageActions,
  AgentMessageFrame,
  AgentUserMessage,
} from "./agent-timeline";
import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";
import {
  useSubagentEntry,
  type AgentSubagentSession,
  type AgentSubagentSessionStore,
} from "./use-agent-subagent";

/** 单只子代理的只读时间线视口：嵌入共享底栏壳层上半区，复用主对话条目、复制、回合底栏与工具弹窗。 */
export function AgentSubagentViewport(props: {
  session: AgentSubagentSession;
  skills: readonly AgentSkillSnapshot[];
  conversation_ref: RefObject<HTMLElement | null>;
  follow_latest: boolean;
  follow_reset_revision: number;
  follow_content: (container: HTMLElement) => void;
  scroll_to_end: (container: HTMLElement) => void;
  on_scroll: (container: HTMLElement) => void;
}): JSX.Element {
  const { session, conversation_ref, follow_latest, follow_content, scroll_to_end, on_scroll } =
    props;
  const { timeline } = session.store;
  const content_ref = useRef<HTMLDivElement | null>(null); // 内容容器节点，监听流式正文增高以维持贴底
  const [selected_tool_id, set_selected_tool_id] = useState<string | null>(null); // 当前打开只读详情弹窗的子工具条目 ID

  const { entryIds, roundIds } = useSyncExternalStore(
    timeline.subscribe,
    timeline.read,
    timeline.read,
  );
  const round_entry = useSubagentEntry(timeline, roundIds[0] ?? null); // 唯一委派轮次条目，驱动末尾回合状态与均速
  const selected_entry = useSubagentEntry(timeline, selected_tool_id);
  const selected_tool = selected_entry?.kind === "tool_call" ? selected_entry : null; // 仅打开仍存在的工具条目详情

  // 快照就绪或重新开启跟随时立即同步贴底。
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    if (session.load_state === "ready" && conversation !== null && follow_latest) {
      scroll_to_end(conversation);
    }
  }, [conversation_ref, follow_latest, scroll_to_end, session.load_state]);

  // 监听视口与流式正文尺寸变化，在跟随态下持续保持贴底。
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    const content = content_ref.current;
    if (session.load_state !== "ready" || conversation === null || content === null) {
      return;
    }
    const observer = new ResizeObserver(() => follow_content(conversation));
    observer.observe(conversation);
    observer.observe(content);
    follow_content(conversation);
    return () => observer.disconnect();
  }, [conversation_ref, follow_content, session.load_state]);

  return (
    <>
      {session.load_state !== "ready" ? (
        <div className="agent-subagent-view__state">
          <AppContentState
            status={session.load_state === "loading" ? "loading" : "error"}
            {...(session.load_state === "error" ? { on_retry: session.retry } : {})}
          />
        </div>
      ) : (
        <section
          ref={conversation_ref}
          className="agent-page__conversation"
          data-following={follow_latest || undefined}
          onScroll={(event) => on_scroll(event.currentTarget)}
        >
          <div ref={content_ref} className="agent-page__conversation-content">
            <div className="agent-page__messages">
              {entryIds.map((entryId) => (
                <SubagentEntryRow
                  key={entryId}
                  timeline={timeline}
                  entryId={entryId}
                  skills={props.skills}
                  follow_reset_revision={props.follow_reset_revision}
                  on_open_tool={set_selected_tool_id}
                />
              ))}
              {round_entry?.kind === "user_message" && round_entry.delivery === "round" ? (
                <AgentRoundFooter
                  user={round_entry}
                  live_speed={
                    <SubagentRoundLiveSpeed store={session.store} round_id={round_entry.id} />
                  }
                />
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

/** 将子代理 250ms 测速订阅收敛在单个速度数字内，并在断线时隐藏实时速度以避免残留假值。 */
function SubagentRoundLiveSpeed(props: {
  store: AgentSubagentSessionStore;
  round_id: string;
}): JSX.Element | null {
  const speed = useSyncExternalStore(
    props.store.subscribe_speed,
    props.store.read_speed,
    props.store.read_speed,
  );
  const { transport } = useAgentControls();
  if (transport !== "ready" || speed?.roundId !== props.round_id) return null;
  return <AgentRoundSpeed speed={speed.tokensPerSecond} />;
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
  const entry = useSubagentEntry(props.timeline, props.entryId);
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
