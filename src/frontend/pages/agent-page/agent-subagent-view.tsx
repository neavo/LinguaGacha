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
import { ArrowDownToLine, ArrowLeft, FolderOpen } from "lucide-react";
import type { AgentEntry, AgentSkillSnapshot } from "@shared/agent";
import type { AgentSubagentSummary } from "@shared/agent-subagent";
import { encode_agent_workspace_path } from "@shared/agent-workspace-file";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  useAgentSkills,
  useAgentSubagents,
  useAgentSubagentStore,
} from "@frontend/app/session/agent/agent-chat-context";
import { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";
import {
  AGENT_STATUS_LABEL_KEYS,
  AGENT_STATUS_TONES,
} from "@frontend/features/agent/agent-round-preview";
import { AgentSubagentAvatar } from "@frontend/features/agent/subagent-persona";
import { SUBAGENT_PERSONA_LABEL_KEYS } from "@frontend/features/agent/subagent-persona-meta";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { StatusMark } from "@frontend/widgets/status-mark";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { useAgentElapsed } from "./agent-entry-status";
import { AgentToolEntryButton } from "./agent-process-entry";
import { useAgentFollowLatest } from "./agent-scroll";
import { AgentAssistantMessage, AgentMessageFrame, AgentUserMessage } from "./agent-timeline";
import { AgentToolDetailDialog } from "./agent-tool-detail-dialog";
import { useAgentFileAction } from "./use-agent-file-action";

type SubagentLoadState = "loading" | "ready" | "error";

/** 单只子代理的只读时间线视图：复用主对话条目与工具弹窗，支持运行中流式围观与历史回看。 */
export function AgentSubagentView(props: {
  chat_id: string;
  subagent_id: string;
  active: boolean;
  on_back: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { skills } = useAgentSkills();
  const subagents = useAgentSubagents();
  const store = useAgentSubagentStore();
  const file_action = useAgentFileAction(props.subagent_id);
  const [timeline] = useState(() => new AgentTimelineStore()); // 本视图独占的局部时间线存储，随卸载释放
  const [load_state, set_load_state] = useState<SubagentLoadState>("loading");
  const [loaded_summary, set_loaded_summary] = useState<AgentSubagentSummary | null>(null); // 供不在最新批次的历史子代理展示摘要
  const [selected_tool_id, set_selected_tool_id] = useState<string | null>(null); // 当前打开只读详情弹窗的子工具条目 ID
  const [reload_seq, set_reload_seq] = useState(0); // 点击失败重试时递增，重新触发拉取
  const [follow_reset_revision, set_follow_reset_revision] = useState(0); // 恢复追底时通知思考面板重置展开态
  const conversation_ref = useRef<HTMLElement | null>(null);
  const content_ref = useRef<HTMLDivElement | null>(null);
  const {
    following: follow_latest,
    follow_content,
    scroll_to_end,
    activate: activate_follow,
    handle_scroll,
  } = useAgentFollowLatest(true);

  if (!props.active && selected_tool_id !== null) {
    set_selected_tool_id(null);
  }
  const active_selected_tool_id = props.active ? selected_tool_id : null;

  const notify_load_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.load_failed"), error);
  });

  // 先订阅增量再拉全量，防止恢复窗口漏掉运行中的流式条目。
  useEffect(() => {
    let cancelled = false;
    let initial_loaded = false;
    const buffered: Parameters<Parameters<typeof store.subscribe_subagent_events>[1]>[0][] = [];

    const load_snapshot = async (silent: boolean): Promise<void> => {
      if (!silent) set_load_state("loading");
      try {
        const snapshot = await store.read_subagent(props.subagent_id);
        if (cancelled) return;
        set_loaded_summary(snapshot.subagent);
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

    const apply_stream_event = (
      event: Parameters<Parameters<typeof store.subscribe_subagent_events>[1]>[0],
    ): void => {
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
  }, [props.chat_id, props.subagent_id, reload_seq, store, timeline]);

  // 运行中的最新摘要优先来自 SSE 切片，并同步刷新本地兜底摘要，避免移出最新批次后头部状态倒流。
  const live_summary = subagents.find((item) => item.id === props.subagent_id);
  if (live_summary !== undefined && live_summary !== loaded_summary) {
    set_loaded_summary(live_summary);
  }
  const summary = live_summary ?? loaded_summary;

  const { entryIds } = useSyncExternalStore(timeline.subscribe, timeline.read, timeline.read);
  const selected_entry = useSubagentEntry(timeline, active_selected_tool_id);
  const selected_tool = selected_entry?.kind === "tool_call" ? selected_entry : null;

  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    if (props.active && load_state === "ready" && conversation !== null && follow_latest) {
      scroll_to_end(conversation);
    }
  }, [props.active, load_state, follow_latest, scroll_to_end]);

  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    const content = content_ref.current;
    if (!props.active || load_state !== "ready" || conversation === null || content === null) {
      return;
    }
    const observer = new ResizeObserver(() => follow_content(conversation));
    observer.observe(conversation);
    observer.observe(content);
    follow_content(conversation);
    return () => observer.disconnect();
  }, [props.active, load_state, follow_content]);

  const scroll_back_to_latest = useCallback((): void => {
    set_follow_reset_revision((revision) => revision + 1);
    activate_follow(conversation_ref.current);
  }, [activate_follow]);

  return (
    <div className="agent-page agent-subagent-view">
      <header className="agent-subagent-view__header">
        <div className="agent-subagent-view__header-inner">
          <div className="agent-subagent-view__left">
            <Tooltip>
              <TooltipTrigger
                render={
                  <AppButton
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("agent_page.subagent.back_to_conversation")}
                    onClick={props.on_back}
                  >
                    <ArrowLeft aria-hidden="true" />
                  </AppButton>
                }
              />
              <TooltipContent side="bottom">
                {t("agent_page.subagent.back_to_conversation")}
              </TooltipContent>
            </Tooltip>
            {summary !== null ? <SubagentHeaderIdentity summary={summary} /> : null}
          </div>
          {summary !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <AppButton
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="agent-subagent-view__workdir text-muted-foreground"
                    disabled={file_action.pending}
                    onClick={() => {
                      const encoded = encode_agent_workspace_path(summary.workDir);
                      if (encoded !== null) void file_action.run({ path: encoded });
                    }}
                  >
                    <FolderOpen aria-hidden="true" />
                    <span className="agent-subagent-view__workdir-text">{summary.workDir}</span>
                  </AppButton>
                }
              />
              <TooltipContent side="bottom">
                {`${t("agent_page.subagent.work_dir")} · ${summary.workDir}`}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </header>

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

/** 独立订阅时钟的头部身份区，避免每秒计时带动下方整段只读时间线重绘。 */
function SubagentHeaderIdentity({ summary }: { summary: AgentSubagentSummary }): JSX.Element {
  const { t } = useI18n();
  const running = summary.status === "running";
  const status_label = t(AGENT_STATUS_LABEL_KEYS[summary.status]);
  const duration = useAgentElapsed(summary.createdAt, running, summary.endedAt ?? undefined);
  return (
    <div className="agent-subagent-view__identity">
      <AgentSubagentAvatar persona={summary.persona} size="lg" />
      <span className="agent-subagent-view__name">
        {t(SUBAGENT_PERSONA_LABEL_KEYS[summary.persona])}
      </span>
      <StatusMark tone={AGENT_STATUS_TONES[summary.status]} label={status_label} />
      {running || summary.endedAt !== null ? (
        <span className="agent-subagent-view__elapsed">{duration}</span>
      ) : null}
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
