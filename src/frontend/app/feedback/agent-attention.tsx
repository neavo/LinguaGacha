import { useI18n } from "@frontend/app/locale/locale-context";
import {
  AGENT_STATUS_LABEL_KEYS,
  format_preview_lines,
  latest_assistant_preview,
  truncate_notification_text,
} from "@frontend/features/agent/agent-round-preview";
import { useContext, useEffect, useRef, type JSX } from "react";
import {
  AgentChatStoreContext,
  useAgentChatId,
  useAgentControls,
  useAgentEntry,
  useAgentTimeline,
} from "@frontend/app/session/agent/agent-chat-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import { request_user_attention } from "./desktop-attention";

/** 后台工程也保留提醒订阅，直到工程的打开周期结束。 */
export function OpenProjectAttention(): JSX.Element {
  const { t } = useI18n();
  const { open_projects } = useDesktopState();
  return (
    <>
      {open_projects.map(({ snapshot, agentChat }) => (
        <AgentChatStoreContext key={snapshot.projectId} value={agentChat}>
          <AgentAttention
            project_name={snapshot.temporary ? t("project.temporary.name") : snapshot.name}
          />
        </AgentChatStoreContext>
      ))}
    </>
  );
}

/** 已请求提醒的会话与提问身份。 */
type RequestedQuestionIdentity = {
  chatId: string;
  id: string;
};

/**
 * 跨路由观察 Agent 待回答提问与普通轮次终态，统一委托桌面适配层发起提醒。
 */
export function AgentAttention({ project_name }: { project_name: string }): null {
  const { t } = useI18n();
  const store = useContext(AgentChatStoreContext);
  const chat_id = useAgentChatId();
  const { state, pendingQuestion, transport, command } = useAgentControls();
  const { latestRoundId } = useAgentTimeline();
  const round = useAgentEntry(latestRoundId);

  const last_question_ref = useRef<RequestedQuestionIdentity | null>(null); // 重连和命令往返保留去重身份
  const running_chat_id_ref = useRef<string | null>(null); // 运行记忆绑定到 chatId，防止切工程时把旧会话运行误判为新会话终态

  useEffect(() => {
    if (chat_id === null || transport !== "ready" || command !== null || pendingQuestion === null) {
      return;
    }
    const last = last_question_ref.current;
    if (last !== null && last.chatId === chat_id && last.id === pendingQuestion.id) {
      return;
    }
    // 发送前锁定身份，宿主返回 false 或播放失败不撤销记录以免重渲染循环尝试。
    last_question_ref.current = {
      chatId: chat_id,
      id: pendingQuestion.id,
    };
    void request_user_attention({
      title: `${project_name} · ${t("agent_page.status.question")}`,
      body: truncate_notification_text(format_preview_lines(pendingQuestion.question.prompt)),
    });
  }, [chat_id, transport, command, pendingQuestion, project_name, t]);

  useEffect(() => {
    if (chat_id === null) {
      running_chat_id_ref.current = null;
      return;
    }
    if (state === "running") {
      running_chat_id_ref.current = chat_id;
      return;
    }
    if (running_chat_id_ref.current !== chat_id) {
      running_chat_id_ref.current = null;
      return;
    }
    if (state === "stopping" || transport !== "ready") {
      return;
    }
    running_chat_id_ref.current = null;
    // 时间线按发生顺序追加，普通用户轮次的终态决定是否提醒。
    if (
      round?.kind === "user_message" &&
      (round.status === "success" || round.status === "error")
    ) {
      const status = t(AGENT_STATUS_LABEL_KEYS[round.status]);
      const assistant =
        round.status === "success" && store
          ? latest_assistant_preview(store.timeline.round(round.id), (id) =>
              store.timeline.entry(id),
            )
          : null;
      const body =
        assistant?.text ||
        format_preview_lines(round.text) ||
        (round.status === "error" ? t("app.feedback.model_request_failed") : status);
      void request_user_attention({
        title: `${project_name} · ${status}`,
        body: truncate_notification_text(body),
      });
    }
  }, [chat_id, state, transport, round, project_name, store, t]);

  return null;
}
