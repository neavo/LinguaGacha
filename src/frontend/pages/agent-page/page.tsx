import { createPortal } from "react-dom";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import { FileText, Image, MessageSquareText, Plus, X } from "lucide-react";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";
import { ProjectScopeContext } from "@frontend/app/navigation/project-scope-context";
import {
  useAgentCanReset,
  useAgentChatActions,
  useAgentChatId,
  useAgentControls,
} from "@frontend/app/session/agent/agent-chat-context";
import { useProjectLifecycle } from "@frontend/app/session/project-lifecycle/project-lifecycle-context";
import { is_project_busy } from "@frontend/app/state/runtime-activity-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@frontend/widgets/tabs";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { AgentConversation } from "./agent-conversation";
import { AgentPreviewPage } from "./agent-preview";
import { AgentFileContext } from "./agent-file-context";
import { useAgentPreviews } from "./use-agent-previews";
import "@frontend/widgets/inline-action-button.css";
import "./agent-documents.css";

const CONVERSATION_TAB = "conversation";

/** 对话身份决定全部页内资源的生命周期。 */
export function AgentPage({
  tabHost,
  active = true,
}: { tabHost?: HTMLElement; active?: boolean } = {}): JSX.Element {
  const chat_id = useAgentChatId();
  // 首次恢复沿用当前组件，真正换对话时释放旧预览标签与编辑状态。
  const [identity, set_identity] = useState({ id: chat_id, generation: 0 });
  if (chat_id && identity.id !== chat_id) {
    set_identity({ id: chat_id, generation: identity.generation + (identity.id ? 1 : 0) });
  }
  const [new_task_open, set_new_task_open] = useState(false);
  return (
    <>
      <AgentPages
        key={identity.generation}
        chat_id={chat_id ?? ""}
        tabHost={tabHost}
        active={active}
        on_request_new_task={() => set_new_task_open(true)}
      />
      {new_task_open && <NewTaskDialog active={active} on_close={() => set_new_task_open(false)} />}
    </>
  );
}

/** 页内标签保留组件实例，会话身份变化才整体释放旧页面。 */
function AgentPages({
  chat_id,
  tabHost,
  active,
  on_request_new_task,
}: {
  chat_id: string;
  tabHost: HTMLElement | undefined;
  active: boolean;
  on_request_new_task: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const { pendingDecision } = useAgentControls();
  const { agent_input_request, navigate_to_route } = useAppNavigation();
  const state = useAgentPreviews(chat_id);
  const { select } = state;
  const conversation_active = active && state.selected === null;
  const return_to_agent = active ? undefined : () => navigate_to_route("agent");
  // 非对话路由下顶栏标签与待回复提醒仍需立即可见，仅延后挂载沉重的对话流并在首次激活后保活。
  const [conversation_mounted, set_conversation_mounted] = useState(conversation_active);
  if (conversation_active && !conversation_mounted) set_conversation_mounted(true);
  const context = useMemo(
    () => ({ open_file: state.open_file, chat_id, active }),
    [state.open_file, chat_id, active],
  );
  const inactive_context = useMemo(() => ({ ...context, active: false }), [context]);
  useEffect(() => {
    if (agent_input_request) select(null);
  }, [agent_input_request, select]);
  const hide_tabs = !tabHost && state.documents.length === 0;
  // 关闭未选中的预览也会移除焦点所在的按钮，等标签与面板一起提交后再恢复焦点。
  const previous = useRef({ selected: state.selected, count: state.documents.length });
  useLayoutEffect(() => {
    const { selected, count } = previous.current;
    previous.current = { selected: state.selected, count: state.documents.length };
    if (selected === state.selected && count <= state.documents.length) return;
    const target = hide_tabs
      ? root.current?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')
      : (tabHost ?? root.current)?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    target?.focus({ preventScroll: true });
  }, [state.selected, state.documents.length, tabHost, hide_tabs]);
  const tabs = (
    <TabsList
      className="agent-pages__tabs"
      data-inactive={!active || undefined}
      hidden={hide_tabs}
      activateOnFocus={false}
    >
      <span className="agent-pages__tab-group agent-pages__tab-group--conversation">
        <TabsTrigger
          className="agent-pages__tab"
          value={CONVERSATION_TAB}
          onClick={return_to_agent}
          data-needs-response={pendingDecision && !conversation_active ? "" : undefined}
        >
          <MessageSquareText aria-hidden="true" />
          <span className="agent-pages__filename">{t("agent_page.document.conversation")}</span>
        </TabsTrigger>
      </span>
      <NewTaskButton on_click={on_request_new_task} />
      {state.documents.map((document) => (
        <span className="agent-pages__tab-group" key={document.path}>
          <Tooltip>
            <TooltipTrigger
              render={
                <TabsTrigger
                  className="agent-pages__tab"
                  value={document.path}
                  onClick={return_to_agent}
                />
              }
            >
              {document.preview === "image" ? (
                <Image aria-hidden="true" />
              ) : (
                <FileText aria-hidden="true" />
              )}
              <span className="agent-pages__filename">{document.name}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">{decodeURIComponent(document.path)}</TooltipContent>
          </Tooltip>
          <button
            type="button"
            className="inline-action-button agent-pages__close"
            aria-label={t("app.action.close")}
            onClick={() => state.close(document.path)}
          >
            <X aria-hidden="true" />
          </button>
        </span>
      ))}
    </TabsList>
  );
  return (
    <Tabs
      ref={root}
      className="agent-pages"
      value={state.selected ?? CONVERSATION_TAB}
      onValueChange={(value) => select(value === CONVERSATION_TAB ? null : String(value))}
    >
      {tabHost ? createPortal(tabs, tabHost) : tabs}
      <TabsContent className="agent-pages__panel" value={CONVERSATION_TAB} keepMounted>
        {conversation_mounted ? (
          <AgentFileContext value={conversation_active ? context : inactive_context}>
            <AgentConversation active={conversation_active} chat_id={chat_id} />
          </AgentFileContext>
        ) : null}
      </TabsContent>
      {state.documents.map((document) => (
        <TabsContent
          className="agent-pages__panel"
          key={document.path}
          value={document.path}
          keepMounted
        >
          <AgentFileContext value={state.selected === document.path ? context : inactive_context}>
            <AgentPreviewPage
              document={document}
              active={active && state.selected === document.path}
              initial_scroll_top={document.initial_scroll_top}
              on_scroll_change={(top) => state.write_scroll(document.path, top)}
            />
          </AgentFileContext>
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** 汇总当前工程会话的新任务可用性与繁忙态，避免按钮和确认弹窗各自维护判断。 */
function use_new_task_state(): { busy: boolean; disabled: boolean } {
  const can_reset = useAgentCanReset();
  const scope = useContext(ProjectScopeContext);
  const { projects } = useRuntimeSnapshot();
  const lifecycle = useProjectLifecycle();
  const busy = scope !== null && is_project_busy(projects?.[scope.projectId]);
  return { busy, disabled: busy || lifecycle.busy || !can_reset };
}

/** 独立订阅新任务可用性，避免草稿和任务状态变化刷新整个对话标签栏。 */
function NewTaskButton({ on_click }: { on_click: () => void }): JSX.Element {
  const { t } = useI18n();
  const { busy, disabled } = use_new_task_state();
  const action_label = t("agent_page.action.new_task");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <TooltipTarget>
            <button
              type="button"
              className="inline-action-button agent-pages__new-task"
              aria-label={action_label}
              disabled={disabled}
              onClick={on_click}
            >
              <Plus aria-hidden="true" />
            </button>
          </TooltipTarget>
        }
      />
      <TooltipContent side="bottom">
        {busy ? t("app.workspace.project_busy") : action_label}
      </TooltipContent>
    </Tooltip>
  );
}

/** 弹窗独立于 `AgentPages`，更换 `chat_id` 重建页面时仍能完成提交。 */
function NewTaskDialog({
  active,
  on_close,
}: {
  active: boolean;
  on_close: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { reset } = useAgentChatActions();
  const { navigate_to_route } = useAppNavigation();
  const { disabled } = use_new_task_state();
  const [submitting, set_submitting] = useState(false);

  /** 功能页等待重置成功再导航，失败时保留弹窗供重试。 */
  async function confirm(): Promise<void> {
    set_submitting(true);
    try {
      await reset();
      on_close();
      if (!active) navigate_to_route("agent");
    } catch (error) {
      push_error_toast(t("app.feedback.update_failed"), error);
    } finally {
      set_submitting(false);
    }
  }

  return (
    <AppConfirmDialog
      open
      submitting={submitting}
      confirmDisabled={disabled}
      description={t("agent_page.confirm.new_task")}
      onConfirm={confirm}
      onClose={on_close}
    />
  );
}
