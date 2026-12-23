import {
  type JSX,
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ArrowDownToLine } from "lucide-react";
import type { AgentEntry, AgentSkillSnapshot } from "@shared/agent";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  useAgentSkills,
  useAgentSubagentStore,
  type AgentSubagentStreamEvent,
} from "@frontend/app/session/agent/agent-chat-context";
import { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AgentToolEntryButton } from "./agent-process-entry";
import { useAgentFollowLatest } from "./agent-scroll";
import { AgentAssistantMessage, AgentMessageFrame, AgentUserMessage } from "./agent-timeline";
import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";

type SubagentLoadState = "loading" | "ready" | "error"; // 首次按需拉取的三态视图状态

/** 单只子代理的只读时间线视图：复用主对话条目与工具弹窗，身份与退出入口统一由工作区组头承接。 */
export function AgentSubagentView(props: { subagent_id: string }): JSX.Element {
  const { t } = useI18n();
  const { skills } = useAgentSkills();
  const store = useAgentSubagentStore();
  const [timeline] = useState(() => new AgentTimelineStore()); // 本视图独占的局部时间线存储，随卸载释放
  const [load_state, set_load_state] = useState<SubagentLoadState>("loading"); // 当前快照加载状态
  const [selected_tool_id, set_selected_tool_id] = useState<string | null>(null); // 当前打开只读详情弹窗的子工具条目 ID
  const [reload_seq, set_reload_seq] = useState(0); // 点击失败重试时递增，重新触发拉取
  const [follow_reset_revision, set_follow_reset_revision] = useState(0); // 恢复追底时通知思考面板重置展开态
  const conversation_ref = useRef<HTMLElement | null>(null); // 滚动视口节点，用于追底与阅读位监听
  const content_ref = useRef<HTMLDivElement | null>(null); // 内容容器节点，监听流式正文增高
  const {
    following: follow_latest,
    follow_content,
    scroll_to_end,
    activate: activate_follow,
    handle_scroll,
  } = useAgentFollowLatest(true);

  // 稳定封装失败提示，避免 `t` 引用变化导致时间线重订阅。
  const notify_load_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.load_failed"), error);
  });

  // 先订阅增量再拉全量，防止恢复窗口漏掉运行中的流式条目。
  useEffect(() => {
    let cancelled = false;
    let initial_loaded = false;
    const buffered: AgentSubagentStreamEvent[] = []; // 首次全量返回前暂存的增量事件

    /** 拉取全量时间线并在首次就绪后按序重放缓冲增量。 */
    const load_snapshot = async (silent: boolean): Promise<void> => {
      if (!silent) set_load_state("loading");
      try {
        const snapshot = await store.read_subagent(props.subagent_id);
        if (cancelled) return;
        timeline.replace(snapshot.entries);
        timeline.notify();
        initial_loaded = true;
        if (buffered.length > 0) {
          for (const event of buffered.splice(0)) apply_stream_event(event);
        }
        set_load_state("ready");
      } catch (error) {
        if (cancelled) return;
        if (!silent) {
          set_load_state("error");
          notify_load_failed(error);
        }
      }
    };

    /** 将单条子代理实时流事件应用到局部时间线存储。 */
    const apply_stream_event = (event: AgentSubagentStreamEvent): void => {
      if (event.type === "resync") {
        void load_snapshot(true);
        return;
      }
      if (event.type === "replace") {
        timeline.replace(event.entries);
      } else {
        timeline.update([event.entry]);
      }
      timeline.notify();
    };

    const unsubscribe = store.subscribe_subagent_events(props.subagent_id, (event) => {
      if (!initial_loaded) {
        buffered.push(event);
        return;
      }
      apply_stream_event(event);
    });

    void load_snapshot(false);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [props.subagent_id, reload_seq, store, timeline]);

  const { entryIds } = useSyncExternalStore(timeline.subscribe, timeline.read, timeline.read);
  const selected_entry = useSubagentEntry(timeline, selected_tool_id);
  const selected_tool = selected_entry?.kind === "tool_call" ? selected_entry : null;

  // 快照就绪或重新切回跟随态时立即同步贴底。
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    if (load_state === "ready" && conversation !== null && follow_latest) {
      scroll_to_end(conversation);
    }
  }, [load_state, follow_latest, scroll_to_end]);

  // 监听视口与流式正文尺寸变化，在跟随态下持续保持贴底。
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    const content = content_ref.current;
    if (load_state !== "ready" || conversation === null || content === null) {
      return;
    }
    const observer = new ResizeObserver(() => follow_content(conversation));
    observer.observe(conversation);
    observer.observe(content);
    follow_content(conversation);
    return () => observer.disconnect();
  }, [load_state, follow_content]);

  /** 点击回底悬浮按钮时复位思考面板展开态并重新开启跟随。 */
  const scroll_back_to_latest = useCallback((): void => {
    set_follow_reset_revision((revision) => revision + 1);
    activate_follow(conversation_ref.current);
  }, [activate_follow]);

  return (
    <div className="agent-page agent-subagent-view">
      {load_state !== "ready" ? (
        <div className="agent-subagent-view__state">
          <AppContentState
            status={load_state === "loading" ? "loading" : "error"}
            {...(load_state === "error"
              ? { on_retry: () => set_reload_seq((seq) => seq + 1) }
              : {})}
          />
        </div>
      ) : (
        <section
          ref={conversation_ref}
          className="agent-page__conversation"
          data-following={follow_latest || undefined}
          onScroll={(event) => handle_scroll(event.currentTarget)}
        >
          <div ref={content_ref} className="agent-page__conversation-content">
            <div className="agent-page__messages">
              {entryIds.map((entryId) => (
                <SubagentEntryRow
                  key={entryId}
                  timeline={timeline}
                  entryId={entryId}
                  skills={skills}
                  follow_reset_revision={follow_reset_revision}
                  on_open_tool={set_selected_tool_id}
                />
              ))}
            </div>
          </div>
        </section>
      )}

      {load_state === "ready" && !follow_latest && entryIds.length > 0 ? (
        <div className="agent-subagent-view__follow">
          <Tooltip>
            <TooltipTrigger
              render={
                <AppButton
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("agent_page.action.follow_latest")}
                  onClick={scroll_back_to_latest}
                >
                  <ArrowDownToLine aria-hidden="true" />
                </AppButton>
              }
            />
            <TooltipContent side="top">{t("agent_page.action.follow_latest")}</TooltipContent>
          </Tooltip>
        </div>
      ) : null}

      {selected_tool === null ? null : (
        <AgentToolDetailDialog
          entry={selected_tool}
          subagent_id={props.subagent_id}
          on_close={() => set_selected_tool_id(null)}
        />
      )}
    </div>
  );
}

/** 按条目 ID 细粒度订阅子代理时间线，避免流式输出重绘已定稿条目。 */
function useSubagentEntry(timeline: AgentTimelineStore, id: string | null): AgentEntry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => timeline.subscribe_entry(id, listener),
    [timeline, id],
  );
  const read = useCallback(() => timeline.entry(id), [timeline, id]);
  return useSyncExternalStore(subscribe, read, read);
}

/** 渲染子代理只读时间线中的单条记录（委派指令、工具行或助手正文）。 */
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
      <AgentMessageFrame role="user" actions={null}>
        <AgentUserMessage text={entry.text} skills={props.skills} />
      </AgentMessageFrame>
    );
  }
  if (entry.kind === "tool_call") {
    return <AgentToolEntryButton entry={entry} on_open={() => props.on_open_tool(entry.id)} />;
  }
  if (entry.kind === "assistant_message") {
    return (
      <AgentMessageFrame role="assistant" actions={null}>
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
