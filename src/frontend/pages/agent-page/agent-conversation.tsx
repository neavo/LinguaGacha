import {
  normalize_source_paths,
  read_file_path,
  read_file_paths,
} from "@frontend/app/desktop/source-paths";
import { useProjectLifecycle } from "@frontend/app/session/project-lifecycle/project-lifecycle-context";
import { ProjectOpenPreviewDialog } from "@frontend/features/project-lifecycle/project-open-preview-dialog";
import type { AgentInputDraft } from "@frontend/app/session/agent/agent-input-draft";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";
import { FileDropTarget } from "@frontend/widgets/interactions/file-drop-target";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { adjust_model_thinking_level } from "@domain/model";
import { find_agent_reference_ranges, format_agent_reference } from "@shared/agent-reference";
import { local_path_to_file_url } from "@shared/agent-workspace-file";
import { PROJECT_FILE_EXTENSION } from "@shared/project/project-file";
import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDownToLine,
  BookA,
  BookOpenCheck,
  BookOpenText,
  Bot,
  Drama,
  FileDiff,
  FileOutput,
  Shrink,
  Sparkles,
  Type,
} from "lucide-react";

import type { ModelSelectionInput } from "@shared/model-selection";
import type { AgentSubagentIdentity } from "@shared/agent-subagent";
import {
  AGENT_INPUT_QUEUE_LIMIT,
  type AgentChatModelBinding,
  type AgentEntry,
  type AgentMessageInput,
  type AgentQueuedInput,
} from "@shared/agent";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import {
  read_selected_model,
  useModelSelection,
  type ModelSelectionController,
} from "@frontend/features/model-selection/use-model-selection";
import {
  confirm_antigravity_risk,
  should_confirm_antigravity_risk,
} from "@frontend/features/model-selection/antigravity-risk";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";
import {
  format_agent_path_request,
  format_agent_translation_request,
} from "@shared/agent-input-steps";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { AppButton } from "@frontend/widgets/app-button";
import { get_shortcut_aria_keys } from "@frontend/widgets/interactions/keyboard-shortcuts";
import { ShortcutTooltipRow } from "@frontend/widgets/interactions/shortcut-kbd";
import { useActionShortcut } from "@frontend/widgets/interactions/use-action-shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import {
  useAgentChatActions,
  useAgentControls,
  useAgentEntry,
  useAgentInput,
  useAgentQueue,
  useAgentSkills,
  useAgentSubagentActivity,
  useAgentTimeline,
} from "@frontend/app/session/agent/agent-chat-context";
import { useProjectSessionUiState } from "@frontend/app/session/project-session-ui-state-context";
import { AgentQuestionCard } from "./agent-question";
import { AgentLanguageControl } from "./agent-language-control";
import { AgentComposer, type AgentComposerHandle } from "./agent-composer";
import { AgentInlineEditor, type AgentInlineEditTarget } from "./agent-inline-editor";
import { AgentInputQueue } from "./agent-input-queue";
import { type AgentMentionInstruction } from "./agent-mention";
import { AgentTaskStatus } from "./agent-task-status";
import { AgentMascot } from "./mascot/agent-mascot";
import type { MascotTipContext } from "./mascot/lingua-mascot-state";
import { AgentRoundNavigator } from "./agent-round-navigator";
import { AgentReferenceLabel } from "./agent-mention-token";
import { AgentSubagentViewport } from "./agent-subagent-view";
import { useAgentSubagentSession } from "./use-agent-subagent";
import { AgentTimeline } from "./agent-timeline";
import { useAgentFollowLatest } from "./agent-scroll";
import { useAgentInputTransition } from "./use-agent-input-transition";
import {
  useAgentTimelineWindow,
  type AgentConversationReadingPosition,
  type AgentConversationReadingState,
} from "./agent-timeline-window";
import "./agent-page.css";

/** 空会话任务入口按配置顺序展示，预置指令不依赖已加载技能。 */
const AGENT_TASK_SUGGESTIONS = [
  {
    skillName: "roleplay",
    suggestionKey: "agent_page.empty.suggestions.roleplay",
    Icon: Drama,
  },
  {
    skillName: "glossary",
    suggestionKey: "agent_page.empty.suggestions.extract_terminology",
    Icon: BookA,
  },
  {
    skillName: "translation",
    suggestionKey: "agent_page.empty.suggestions.translate_full_text",
    Icon: BookOpenText,
  },
  {
    skillName: "translation",
    suggestionKey: "agent_page.empty.suggestions.review_translation",
    Icon: BookOpenCheck,
  },
] as const;
/** 同一个系统确认框承接首条发送与已有对话关闭思考两个用户动作。 */
type PendingThinkingOffAction =
  | { kind: "send"; message: AgentMessageInput }
  | { kind: "select_model"; change: ModelSelectionInput };

/** 压缩直接执行会话命令，其余指令在空态与会话态都可预置草稿。 */
function useAgentInstructions(options: {
  t: ReturnType<typeof useI18n>["t"];
  compactable: boolean | null; // 没有空闲会话时为 null，无法判断是否需要压缩。
  composer_ref: RefObject<AgentComposerHandle | null>;
  on_compact: () => void;
}): readonly AgentMentionInstruction[] {
  const { t, compactable, composer_ref, on_compact } = options;
  return useMemo(
    () => [
      {
        id: "compact_context",
        icon: Shrink,
        title: t("agent_page.mention.instructions.compact_context.title"),
        description: t(
          compactable === false
            ? "agent_page.mention.instructions.compact_context.unnecessary"
            : "agent_page.mention.instructions.compact_context.description",
        ),
        disabled: compactable !== true,
        execute: on_compact,
      },
      {
        id: "update_file",
        icon: FileDiff,
        title: t("agent_page.mention.instructions.update_file.title"),
        description: t("agent_page.mention.instructions.update_file.description"),
        execute: () => {
          const request = format_agent_path_request(
            t,
            `${format_agent_reference({ kind: "skill", name: "project-operation" })}\n${t("agent_page.mention.instructions.update_file.request")}`,
            [],
          );
          composer_ref.current?.append_draft(request.text, request.selection);
        },
      },
      {
        id: "change_game_font",
        icon: Type,
        title: t("game_font_page.title"),
        description: t("agent_page.mention.instructions.change_game_font.description"),
        execute: () => {
          const request = format_agent_path_request(
            t,
            t("agent_page.mention.instructions.change_game_font.font_file"),
            [],
            format_agent_path_request(
              t,
              t("agent_page.mention.instructions.change_game_font.game_path"),
              [],
              t("agent_page.mention.instructions.change_game_font.request"),
            ).text,
          );
          composer_ref.current?.append_draft(request.text, request.selection);
        },
      },
      {
        id: "export_translation",
        icon: FileOutput,
        title: t("app.translation_export.action"),
        description: t("agent_page.mention.instructions.export_translation.description"),
        execute: () => {
          composer_ref.current?.append_draft(
            `${t("app.translation_export.agent_request")} ${format_agent_reference({ kind: "skill", name: "project-operation" })}`,
          );
        },
      },
    ],
    [compactable, composer_ref, on_compact, t],
  );
}

/** 绑定条目失效时回退全局主控，等级失效时按当前能力校正。 */
function resolve_chat_selection(
  snapshot: ModelSelectionController["snapshot"],
  binding: AgentChatModelBinding | null,
): Pick<ModelSelectionController, "snapshot" | "agent_thinking_level"> {
  if (binding === null) return { snapshot };
  const bound = snapshot.models.find((model) => model.id === binding.id);
  if (!bound) return { snapshot };
  return {
    agent_thinking_level: adjust_model_thinking_level(
      binding.thinkingLevel,
      bound.available_thinking_levels,
    ),
    snapshot: {
      ...snapshot,
      model_selection: { ...snapshot.model_selection, agent: bound.id },
    },
  };
}

/** 只警告支持思考且明确关闭思考的模型。 */
function should_confirm_thinking_off(
  model: ReturnType<typeof read_selected_model>,
  thinking_level: ModelSelectionController["agent_thinking_level"] | null,
): boolean {
  return (
    model !== null && thinking_level === "OFF" && model.available_thinking_levels.includes("OFF")
  );
}

/** 预填请求只交给编辑器一次，锁定时等待解锁，选区由编辑器事务应用。 */
function useAgentInputRequest(
  composer_ref: RefObject<AgentComposerHandle | null>,
  enabled: boolean,
) {
  const { agent_input_request, clear_agent_input_request } = useAppNavigation();
  const consumed = useRef<typeof agent_input_request>(null); // 跳过 StrictMode 重放的同一次请求。
  useEffect(() => {
    const request = agent_input_request;
    if (!enabled || request === null || consumed.current === request) return;
    if (!composer_ref.current?.append_draft(request.text, request.selection)) return;
    consumed.current = request;
    clear_agent_input_request();
  }, [agent_input_request, clear_agent_input_request, composer_ref, enabled]);
}

/** 转正目录取自本机引用和内联上传引用记录的来源。 */
function collect_effective_anchor_paths(
  message: AgentMessageInput,
  draft: AgentInputDraft,
): string[] {
  return normalize_source_paths(
    find_agent_reference_ranges(message.text).flatMap(({ reference }) => {
      if (reference.kind === "file" && local_path_to_file_url(reference.path) !== null)
        return [reference.path];
      if (reference.kind === "image" || reference.kind === "upload") {
        const source = draft.read_source_path(reference.path);
        if (source !== null) return [source];
      }
      return [];
    }),
  );
}

/** 只有单独添加且能读取本机路径的工程文件才进入预览。 */
function read_project_file(files: readonly File[]): string | null {
  const [file] = files;
  return files.length === 1 && file?.name.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
    ? read_file_path(file)
    : null;
}

/** 空白对话使用统一工程会话中的任务建议。 */
function AgentEmptySuggestions({
  append_draft,
}: {
  append_draft: (text: string) => void;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="agent-page__empty">
      <div className="agent-page__empty-intro">
        <Bot className="agent-page__empty-icon" aria-hidden="true" />
        <p className="agent-page__empty-message">{t("agent_page.empty.message")}</p>
      </div>
      <div className="agent-page__suggestions">
        <button
          type="button"
          className="agent-page__suggestion"
          onClick={() => append_draft(t("agent_page.empty.suggestions.capabilities"))}
        >
          <Sparkles className="agent-page__suggestion-icon" aria-hidden="true" />
          <span className="agent-page__suggestion-label">
            {t("agent_page.empty.suggestions.capabilities")}
          </span>
        </button>
        {AGENT_TASK_SUGGESTIONS.map(({ skillName, suggestionKey, Icon }) => (
          <button
            key={suggestionKey}
            type="button"
            className="agent-page__suggestion"
            onClick={() =>
              append_draft(
                `${t(suggestionKey)} ${format_agent_reference({ kind: "skill", name: skillName })}`,
              )
            }
          >
            <Icon className="agent-page__suggestion-icon" aria-hidden="true" />
            <span className="agent-page__suggestion-label">
              {t(suggestionKey)}{" "}
              <span className="agent-mention-token">
                <AgentReferenceLabel
                  reference={{ kind: "skill", name: skillName }}
                  label={skillName}
                />
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** 会话事实由跨路由 Chat Store 提供，页面统一承接主对话与只读子代理视口并共享单一底栏。 */
export function AgentConversation({
  active = true,
  chat_id = "",
  active_subagent_id = null,
  on_open_subagent,
}: {
  active?: boolean;
  chat_id?: string;
  active_subagent_id?: string | null;
  on_open_subagent?: ((subagent: AgentSubagentIdentity) => void) | undefined;
}): JSX.Element {
  const viewing_subagent = active && active_subagent_id != null; // 仅在对话面板前台且选中子代理时进入只读视角
  const main_active = active && !viewing_subagent; // 主对话时间线前台态，决定分窗、滚动监听与快捷键归属
  const { t } = useI18n();
  const { navigate_to_route } = useAppNavigation();
  const { active_project } = useDesktopState();
  const { get_page_ui_state, set_page_ui_state } = useProjectSessionUiState();
  const [initial_reading] = useState<AgentConversationReadingState | null>(() => {
    if (!chat_id) return null;
    const saved = get_page_ui_state<AgentConversationReadingState>("agent-conversation");
    return saved?.chat_id === chat_id ? saved : null;
  });

  const timeline = useAgentTimeline();
  const controls = useAgentControls();
  const { inputQueue } = useAgentQueue();
  const { skills } = useAgentSkills();
  const input = useAgentInput();
  const lifecycle = useProjectLifecycle();
  const agent_actions = useAgentChatActions();
  const model_selection = useModelSelection(active);
  const subagent = useAgentSubagentSession(viewing_subagent ? active_subagent_id : null);
  const subagent_activity = useAgentSubagentActivity(
    viewing_subagent ? active_subagent_id : undefined,
  ); // 仅当目标子代理处于运行中时返回非空动态文案
  const page_ref = useRef<HTMLDivElement | null>(null);
  const conversation_ref = useRef<HTMLElement | null>(null);
  const conversation_content_ref = useRef<HTMLDivElement | null>(null);
  const subagent_conversation_ref = useRef<HTMLElement | null>(null); // 子代理滚动视口节点，供共享跟随开关控制
  const composer_ref = useRef<AgentComposerHandle | null>(null);
  const [preview_project_path, set_preview_project_path] = useState<string | null>(null);
  const {
    following: follow_latest,
    follow_content: follow_conversation_content,
    scroll_to_end: scroll_conversation_to_end,
    scroll_to_top: scroll_conversation_to_top,
    activate: activate_conversation_follow,
    deactivate: deactivate_conversation_follow,
    handle_scroll: handle_conversation_scroll,
  } = useAgentFollowLatest(initial_reading?.follow_latest ?? true);
  const {
    following: subagent_follow_latest,
    follow_content: follow_subagent_content,
    scroll_to_end: scroll_subagent_to_end,
    activate: activate_subagent_follow,
    deactivate: deactivate_subagent_follow,
    handle_scroll: handle_subagent_scroll,
  } = useAgentFollowLatest(true); // 解构稳定回调，避免快捷键与切换回调随每次渲染重建
  const [follow_reset_revision, set_follow_reset_revision] = useState(0);
  const [subagent_follow_reset_revision, set_subagent_follow_reset_revision] = useState(0); // 子代理重新开启跟随时复位思考折叠态
  const [fork_round_id, set_fork_round_id] = useState<string | null>(null); // 弹窗绑定轮次身份，提交时由后端重新校验
  const [pending_thinking_off_action, set_pending_thinking_off_action] =
    useState<PendingThinkingOffAction | null>(null);
  const [chat_model_updating, set_chat_model_updating] = useState(false); // 当前工程对话级切模的请求中状态
  /** 页面只允许一个历史或队列目标进入原位编辑，普通 Composer 始终保持独立草稿。 */
  const [active_inline_edit, set_active_inline_edit] = useState<AgentInlineEditTarget | null>(null);

  if (!main_active) {
    if (fork_round_id !== null) set_fork_round_id(null);
    if (pending_thinking_off_action !== null) set_pending_thinking_off_action(null);
  }

  // 切入新的子代理视口时默认开启贴底跟随，不沿用上一只子代理的手动滚动位。
  useLayoutEffect(() => {
    if (!viewing_subagent) return;
    activate_subagent_follow(subagent_conversation_ref.current);
  }, [active_subagent_id, activate_subagent_follow, viewing_subagent]);

  const persist_reading = useCallback(
    (reading: AgentConversationReadingPosition): void => {
      if (!chat_id) return;
      set_page_ui_state<AgentConversationReadingState>("agent-conversation", {
        ...reading,
        chat_id,
      });
    },
    [chat_id, set_page_ui_state],
  );

  const timeline_window = useAgentTimelineWindow({
    active: main_active,
    initial_reading,
    round_ids: timeline.roundIds,
    round_entry_counts: timeline.roundEntryCounts,
    conversation_ref,
    activate_follow: activate_conversation_follow,
    deactivate_follow: deactivate_conversation_follow,
    scroll_to_top: scroll_conversation_to_top,
    on_reading_change: persist_reading,
  });

  const active_follow_latest = viewing_subagent ? subagent_follow_latest : follow_latest; // 共享底栏跟随开关的当前激活态
  const follow_latest_disabled = viewing_subagent && subagent?.load_state !== "ready"; // 子代理未就绪时禁用跟随开关与快捷键

  /** 页面级快捷键与底栏按钮共享同一条跟随切换入口，按当前激活视口分发。 */
  const toggle_follow_latest = useCallback((): void => {
    if (viewing_subagent) {
      if (subagent_follow_latest) {
        deactivate_subagent_follow();
        return;
      }
      set_subagent_follow_reset_revision((revision) => revision + 1);
      activate_subagent_follow(subagent_conversation_ref.current);
      return;
    }
    if (follow_latest) {
      deactivate_conversation_follow();
      timeline_window.pin_current_position();
      return;
    }
    set_follow_reset_revision((revision) => revision + 1);
    timeline_window.reset_to_latest();
    activate_conversation_follow(conversation_ref.current);
  }, [
    activate_conversation_follow,
    activate_subagent_follow,
    deactivate_conversation_follow,
    deactivate_subagent_follow,
    follow_latest,
    subagent_follow_latest,
    timeline_window,
    viewing_subagent,
  ]);

  useActionShortcut({
    action: "follow_latest",
    enabled: active && !follow_latest_disabled,
    allow_in_text_editing: true,
    on_trigger: toggle_follow_latest,
  });
  const is_running = controls.state !== "idle";
  const workspace_apply_running = timeline.workspaceApplyRunning;
  const agent_restoring = controls.transport === "restoring";
  const compacting = timeline.compacting;
  const compactable =
    controls.transport === "ready" && controls.state === "idle" && controls.command === null
      ? controls.context.compactable
      : null;
  // 暂停队列复用 Composer 的 continue 提交，不建立独立恢复控件。
  const can_continue_queue = !is_running && inputQueue.paused && inputQueue.items.length > 0;
  const unavailable_reason =
    controls.transport === "disconnected"
      ? "disconnected"
      : agent_restoring || controls.transport === "restore_failed"
        ? "restoring"
        : null;

  const edit_entry = useAgentEntry(
    active_inline_edit?.kind === "entry" ? active_inline_edit.entryId : null,
  );
  // 换对话、换工程或其它入口替换历史后，原位编辑目标失去事实即自动退出。
  const inline_edit_target_exists =
    active_inline_edit === null
      ? true
      : active_inline_edit.kind === "queue"
        ? inputQueue.items.some((item) => item.id === active_inline_edit.itemId)
        : edit_entry !== undefined;
  if (active_inline_edit !== null && !inline_edit_target_exists) {
    set_active_inline_edit(null);
  }

  /** 开启跟随时在布局阶段归底。后续内容变化由统一观察入口接管。 */
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    if (main_active && conversation !== null && follow_latest)
      scroll_conversation_to_end(conversation);
  }, [main_active, follow_latest, scroll_conversation_to_end]);

  // 外层只有一个显式滚动写入者。图片、详情与流式内容的尺寸变化共用同一观察入口。
  useLayoutEffect(() => {
    const conversation = conversation_ref.current;
    const content = conversation_content_ref.current;
    if (!main_active || conversation === null || content === null) return;
    const observer = new ResizeObserver(() => follow_conversation_content(conversation));
    observer.observe(conversation);
    observer.observe(content);
    follow_conversation_content(conversation);
    return () => observer.disconnect();
  }, [main_active, follow_conversation_content]);

  /** 命令失败只投影为页面 Toast，不写回共享会话状态。 */
  const show_command_error = useCallback(
    (error: unknown, fallback_key: LocaleKey): void => {
      push_error_toast(t(fallback_key), error);
    },
    [t],
  );

  const displayed_model_binding = viewing_subagent
    ? (subagent?.model ?? controls.model)
    : controls.model; // 子代理视角展示其启动模型绑定，加载期间回退主对话模型
  const chat_selection = useMemo(
    () => resolve_chat_selection(model_selection.snapshot, displayed_model_binding),
    [model_selection.snapshot, displayed_model_binding],
  );
  const effective_model_selection: ModelSelectionController = {
    ...model_selection,
    ...chat_selection,
    updating: model_selection.updating || chat_model_updating,
  };
  const selected_agent_model = read_selected_model(effective_model_selection, "agent"); // 当前工程实际生效的主控模型
  const selected_agent_thinking_level = selected_agent_model?.thinking_level ?? null;

  const search_model_unconfigured =
    !model_selection.loading && model_selection.snapshot.model_selection.agent_search === null; // 快照就绪后检测是否尚未设置搜索模型
  const media_model_unconfigured =
    !model_selection.loading && model_selection.snapshot.model_selection.agent_media === null; // 快照就绪后检测音视频模型是否仍跟随主控模型
  const tip_context = useMemo<MascotTipContext>(
    () => ({ search_model: search_model_unconfigured, media_model: media_model_unconfigured }),
    [search_model_unconfigured, media_model_unconfigured],
  ); // 聚合桌宠小 Tip 适用条件并稳定引用，避免无关重渲染触发 effect
  const conversation_started = timeline.entryIds.length > 0; // 公开时间线出现条目才表示用户已开始对话
  const show_empty_project_placeholder =
    active_project?.snapshot.temporary === true &&
    active_project.snapshot.file_count === 0 &&
    !conversation_started; // 空工程首条消息优先提示拖入翻译素材。
  const thinking_off_confirmation_required =
    !can_continue_queue &&
    !conversation_started &&
    should_confirm_thinking_off(selected_agent_model, selected_agent_thinking_level);

  /** 页面内所有普通发送共用同一条实际提交出口，确认框只延迟调用它。 */
  const send_message = useCallback(
    async (message: AgentMessageInput): Promise<boolean> => {
      try {
        if (active_project?.snapshot.temporary && !can_continue_queue) {
          const saved = await lifecycle.save_temporary_project({
            projectId: active_project.snapshot.projectId,
            anchor_paths: collect_effective_anchor_paths(message, input.draft),
          });
          if (saved === null) return false;
          await saved.agentChat.send_after_ready(message);
        } else if (can_continue_queue) {
          await agent_actions.continue(message.text === "" ? undefined : message);
        } else {
          await agent_actions.send(message);
        }
        return true;
      } catch (error: unknown) {
        show_command_error(
          error,
          can_continue_queue ? "agent_page.error.continue" : "agent_page.error.send",
        );
        return false;
      }
    },
    [active_project, agent_actions, can_continue_queue, input.draft, lifecycle, show_command_error],
  );

  /** 普通发送继续使用底部 Composer。历史修订已由消息原位编辑器独立承接。 */
  const submit_message = (message: AgentMessageInput): void => {
    if (active_inline_edit !== null) return;
    if (thinking_off_confirmation_required) {
      set_pending_thinking_off_action({ kind: "send", message });
      return;
    }
    void send_message(message);
  };

  /** 空对话修改全局默认；已产生对话记录后只修改当前工程自身，不影响全局和其他工程。 */
  const commit_agent_model_selection = useCallback(
    async (change: ModelSelectionInput): Promise<void> => {
      if (!conversation_started) {
        await model_selection.select_model({ target: "agent", ...change });
        return;
      }
      // 能力校正只影响当前生效等级。重复点选同一模型时，只有显式选择等级才改写绑定。
      if (
        controls.model?.id === change.entry_id &&
        (change.thinking_level === undefined ||
          controls.model.thinkingLevel === change.thinking_level)
      )
        return;
      // 已有对话从其他供应商切入 Antigravity 前先由用户确认风险。
      const next_model = model_selection.snapshot.models.find(
        (item) => item.id === change.entry_id,
      );
      if (
        should_confirm_antigravity_risk(
          selected_agent_model?.provider_id,
          next_model?.provider_id,
        ) &&
        !(await confirm_antigravity_risk())
      )
        return;
      set_chat_model_updating(true);
      try {
        await agent_actions.selectModel(change);
      } catch (error: unknown) {
        show_command_error(error, "app.feedback.save_failed");
      } finally {
        set_chat_model_updating(false);
      }
    },
    [
      agent_actions,
      controls.model,
      conversation_started,
      model_selection,
      selected_agent_model?.provider_id,
      show_command_error,
    ],
  );

  /** 已有对话切到关闭思考前先挂起确认，否则直接保存选择；返回 true 时通知触发入口关闭自身以让出焦点。 */
  const change_agent_model_selection = (change: ModelSelectionInput): boolean => {
    const next_level =
      change.thinking_level ??
      (change.entry_id === selected_agent_model?.id
        ? selected_agent_thinking_level
        : model_selection.snapshot.models.find((item) => item.id === change.entry_id)
            ?.thinking_level);
    if (
      conversation_started &&
      selected_agent_model !== null &&
      selected_agent_thinking_level !== "OFF" &&
      next_level === "OFF"
    ) {
      set_pending_thinking_off_action({ kind: "select_model", change });
      return true;
    }
    void commit_agent_model_selection(change);
    return false;
  };

  /** 菜单与失败块共用宿主压缩入口及错误反馈，菜单筛选文本由 Composer 移除。 */
  const compact_context = useCallback((): void => {
    void agent_actions.compactContext().catch((error: unknown) => {
      show_command_error(error, "agent_page.error.compact");
    });
  }, [agent_actions, show_command_error]);
  const instructions = useAgentInstructions({
    t,
    compactable,
    composer_ref,
    on_compact: compact_context,
  });

  /** 发送失败保留确认框；模型更新由提交入口自行反馈错误后关闭。 */
  const confirm_pending_thinking_off_action = async (): Promise<void> => {
    const action = pending_thinking_off_action;
    if (action === null) return;
    if (action.kind === "select_model") {
      set_pending_thinking_off_action(null); // 先关闭思考提示框，避免后续切入反重力时叠加两层确认框
      await commit_agent_model_selection(action.change);
    } else if (await send_message(action.message)) {
      set_pending_thinking_off_action(null);
    }
  };

  /** 取消只撤销待确认动作，不发送消息也不更新模型。 */
  const close_pending_thinking_off_action = (): void => {
    set_pending_thinking_off_action(null);
  };

  /** 历史消息编辑只建立独立原位目标，不改写普通 Composer 草稿。 */
  const start_edit = useCallback(
    (entry: Extract<AgentEntry, { kind: "user_message" | "assistant_message" }>): void => {
      set_active_inline_edit(
        entry.kind === "user_message"
          ? {
              kind: "entry",
              entryId: entry.id,
              role: "user",
              message: {
                text: entry.text,
              },
            }
          : {
              kind: "entry",
              entryId: entry.id,
              role: "assistant",
              message: {
                text: entry.parts
                  .filter((part) => part.kind === "text")
                  .map((part) => part.text)
                  .join(""),
              },
            },
      );
    },
    [],
  );

  /** 原位修订统一走现有后端命令。成功后由编辑器关闭自身。 */
  const save_inline_edit = useCallback(
    async (message: AgentMessageInput): Promise<void> => {
      const target = active_inline_edit;
      if (target === null) return;
      if (target.kind === "queue") {
        await agent_actions.updateQueuedMessage(target.itemId, message);
        input.replace_history(target.message.text, message.text);
        return;
      }
      await agent_actions.reviseRound(target.entryId, message);
      if (target.role === "user") {
        input.replace_history(target.message.text, message.text);
      }
    },
    [agent_actions, active_inline_edit, input],
  );

  /** 保存成功和取消共用同一关闭入口。失败由原位编辑器保留草稿。 */
  const cancel_inline_edit = useCallback((): void => {
    set_active_inline_edit(null);
  }, []);

  /** 时间线与队列只决定编辑目标，共享同一套编辑器装配。 */
  const render_inline_editor = useCallback(
    (target: AgentInlineEditTarget): JSX.Element => {
      return (
        <AgentInlineEditor
          target={target}
          skills={skills}
          command={controls.command}
          unavailable_reason={unavailable_reason}
          on_save={save_inline_edit}
          on_saved={cancel_inline_edit}
          on_cancel={cancel_inline_edit}
        />
      );
    },
    [controls.command, cancel_inline_edit, save_inline_edit, skills, unavailable_reason],
  );

  /** 仅在当前历史目标的位置挂载原位编辑器。 */
  const render_entry_editor = useCallback(
    (entry: Extract<AgentEntry, { kind: "user_message" | "assistant_message" }>) => {
      if (
        active_inline_edit?.kind !== "entry" ||
        active_inline_edit.entryId !== entry.id ||
        active_inline_edit.role !== (entry.kind === "user_message" ? "user" : "assistant")
      ) {
        return null;
      }
      return render_inline_editor(active_inline_edit);
    },
    [active_inline_edit, render_inline_editor],
  );

  /** 队列目标复用同一原位编辑器。 */
  const start_queue_edit = (item: AgentQueuedInput): void => {
    set_active_inline_edit({
      kind: "queue",
      itemId: item.id,
      message: { text: item.text },
    });
  };

  /** 仅在当前队列目标的位置挂载原位编辑器。 */
  const render_queue_editor = useCallback(
    (item: AgentQueuedInput) => {
      if (active_inline_edit?.kind !== "queue" || active_inline_edit.itemId !== item.id) {
        return null;
      }
      return render_inline_editor(active_inline_edit);
    },
    [active_inline_edit, render_inline_editor],
  );

  /** 队列窄命令共享页面 Toast 映射，不污染会话状态。 */
  const run_queue_command = (
    command: () => Promise<void>,
    fallback_key: LocaleKey,
  ): Promise<void> => {
    return command().catch((error: unknown) => show_command_error(error, fallback_key));
  };

  /** stop 失败保留运行态，由页面 Toast 提示后允许继续尝试。 */
  const stop = useCallback(async (): Promise<void> => {
    try {
      await agent_actions.stop();
    } catch (error) {
      show_command_error(error, "agent_page.error.stop");
    }
  }, [agent_actions, show_command_error]);

  /** “继续”把所有尾部失败交给后端唯一恢复入口判断并续跑。 */
  const continue_latest_round = useCallback((): void => {
    void agent_actions.continue().catch((error: unknown) => {
      show_command_error(error, "agent_page.error.continue");
    });
  }, [agent_actions, show_command_error]);

  /** 时间线批注写入普通 Composer 草稿，由用户继续编辑和发送。 */
  const add_response_annotation = useCallback(
    (annotation: Parameters<AgentComposerHandle["add_response_annotation"]>[0]): void => {
      composer_ref.current?.add_response_annotation(annotation);
    },
    [],
  );

  // 状态区只在存在内容时占位。容量判断与共享队列上限保持同源。
  const has_input_queue = inputQueue.items.length > 0;
  const queue_full = inputQueue.items.length >= AGENT_INPUT_QUEUE_LIMIT;
  const pending_question = controls.pendingQuestion;
  const input_transition = useAgentInputTransition(
    pending_question,
    composer_ref,
    active,
    viewing_subagent,
  );

  const composer_locked =
    !active ||
    viewing_subagent ||
    lifecycle.busy ||
    active_inline_edit !== null ||
    input_transition.locked ||
    preview_project_path !== null;
  useAgentInputRequest(
    composer_ref,
    !composer_locked && controls.transport === "ready" && controls.command === null,
  );

  const follow_latest_label = t("agent_page.action.follow_latest");
  const follow_latest_status = t("app.tooltip.value", {
    TITLE: follow_latest_label,
    VALUE: t(active_follow_latest ? "app.state.enabled" : "app.state.disabled"),
  });
  const follow_latest_control = (
    <Tooltip>
      <TooltipTrigger
        render={
          <AppButton
            type="button"
            className="agent-page__follow-control"
            size="icon-sm"
            variant="outline"
            disabled={follow_latest_disabled}
            aria-label={follow_latest_label}
            aria-pressed={active_follow_latest}
            aria-keyshortcuts={get_shortcut_aria_keys("follow_latest")}
            onClick={toggle_follow_latest}
          >
            <ArrowDownToLine aria-hidden="true" />
          </AppButton>
        }
      />
      <TooltipContent>
        <ShortcutTooltipRow label={follow_latest_status} shortcut="follow_latest" />
      </TooltipContent>
    </Tooltip>
  );

  const history_disabled =
    controls.command !== null ||
    is_running ||
    compacting ||
    unavailable_reason !== null ||
    active_inline_edit !== null;

  /** 主对话统一处理拖放、选择和粘贴。工程预览优先于草稿编辑。 */
  function handle_files(files: readonly File[]): void {
    const project = read_project_file(files);
    if (project !== null) {
      set_preview_project_path(project);
      return;
    }
    if (active_project?.snapshot.temporary && !conversation_started && input.draft.is_empty()) {
      // 混入无路径的截图时整批交给编辑器，避免预填时丢失附件。重复路径只导入一次。
      const { paths, skipped } = read_file_paths(files);
      const source_paths = normalize_source_paths(paths);
      if (skipped.length === 0 && source_paths.length > 0) {
        composer_ref.current?.append_draft(format_agent_translation_request(t, source_paths).text);
        return;
      }
    }
    composer_ref.current?.insert_files(files);
  }

  return (
    <div ref={page_ref} className="agent-page">
      <FileDropTarget
        label={t("app.drop.release")}
        target_ref={page_ref}
        enabled={!composer_locked && controls.command === null}
        on_files={handle_files}
      />
      {preview_project_path !== null ? (
        <ProjectOpenPreviewDialog
          path={preview_project_path}
          on_close={() => set_preview_project_path(null)}
        />
      ) : null}
      <section
        ref={conversation_ref}
        className="agent-page__conversation"
        aria-label={t("agent_page.title")}
        hidden={viewing_subagent}
        data-following={follow_latest || undefined}
        onScroll={(event) => {
          if (main_active) {
            const following_now = handle_conversation_scroll(event.currentTarget);
            timeline_window.handle_scroll(event.currentTarget, following_now);
          }
        }}
      >
        <div ref={conversation_content_ref} className="agent-page__conversation-content">
          {controls.transport === "restore_failed" ? (
            <AppContentState status="error" on_retry={agent_actions.reconnect} />
          ) : agent_restoring ? (
            <div className="agent-page__empty" data-content-loading role="status">
              <div className="agent-page__empty-intro">
                <Bot className="agent-page__empty-icon" aria-hidden="true" />
                <p>{t("agent_page.loading")}</p>
              </div>
            </div>
          ) : timeline.entryIds.length === 0 ? (
            <AgentEmptySuggestions
              append_draft={(text) => composer_ref.current?.append_draft(text)}
            />
          ) : (
            <AgentTimeline
              skills={skills}
              active={main_active}
              visible_round_ids={timeline_window.visible_round_ids}
              compact_available={compactable === true}
              on_compact={compact_context}
              follow_reset_revision={follow_reset_revision}
              on_continue={is_running || compacting ? undefined : continue_latest_round}
              on_edit={start_edit}
              render_entry_editor={render_entry_editor}
              on_add_annotation={add_response_annotation}
              on_fork={set_fork_round_id}
              fork_disabled={history_disabled}
              revision_disabled={history_disabled}
              continue_disabled={controls.command !== null || unavailable_reason !== null}
              on_open_subagent={on_open_subagent}
              annotation_disabled={
                controls.command !== null ||
                active_inline_edit !== null ||
                unavailable_reason !== null
              }
            />
          )}
        </div>
      </section>
      {conversation_started && !viewing_subagent ? (
        <AgentRoundNavigator
          active={main_active}
          conversation_ref={conversation_ref}
          on_jump={timeline_window.jump_to_round}
        />
      ) : null}
      {subagent !== null ? (
        <AgentSubagentViewport
          key={`${chat_id}:${subagent.id}`}
          session={subagent}
          skills={skills}
          conversation_ref={subagent_conversation_ref}
          follow_latest={subagent_follow_latest}
          follow_reset_revision={subagent_follow_reset_revision}
          follow_content={follow_subagent_content}
          scroll_to_end={scroll_subagent_to_end}
          on_scroll={handle_subagent_scroll}
        />
      ) : null}

      <div ref={input_transition.region_ref} className="agent-page__bottom-region">
        <div ref={input_transition.area_ref} className="agent-page__input-area">
          <div
            ref={input_transition.status_ref}
            className="agent-page__status-zone"
            inert={input_transition.locked || undefined}
          >
            <AgentTaskStatus
              doing={viewing_subagent ? subagent_activity : controls.doing}
              running={viewing_subagent ? subagent_activity !== null : is_running}
            />
            {!viewing_subagent && has_input_queue ? (
              <div className="agent-page__status-queue-row">
                <AgentInputQueue
                  queue={inputQueue}
                  disabled={
                    controls.command !== null ||
                    active_inline_edit !== null ||
                    unavailable_reason !== null
                  }
                  active_edit_item_id={
                    active_inline_edit?.kind === "queue" ? active_inline_edit.itemId : null
                  }
                  render_item_editor={render_queue_editor}
                  on_edit={start_queue_edit}
                  on_delete={(id) =>
                    run_queue_command(
                      () => agent_actions.deleteQueuedMessage(id),
                      "app.feedback.delete_failed",
                    )
                  }
                  on_reorder={(ids) =>
                    run_queue_command(
                      () => agent_actions.reorderQueuedMessages(ids),
                      "app.feedback.modify_failed",
                    )
                  }
                  on_send_now={(id) =>
                    run_queue_command(
                      () => agent_actions.sendQueuedMessage(id),
                      "agent_page.error.queue_send",
                    )
                  }
                />
              </div>
            ) : null}
            {follow_latest_control}
          </div>

          <div className="agent-page__operation-zone">
            <AgentMascot
              active={active}
              agent_running={is_running || compacting}
              chat_running={controls.state === "running"}
              attention={!viewing_subagent && pending_question !== null}
              has_error={
                controls.transport === "restore_failed" || controls.transport === "disconnected"
              }
              restoring={agent_restoring}
              tip_context={tip_context}
              status_zone_ref={input_transition.status_ref}
              completed_round={controls.completedRound}
              on_open_model_settings={() => navigate_to_route("model")}
            />
            <div
              ref={input_transition.question_ref}
              className="agent-page__question-slot"
              inert={viewing_subagent || pending_question === null || undefined}
            >
              {input_transition.visible_question === null ? null : (
                <AgentQuestionCard
                  key={input_transition.visible_question.id} // 切换问题时丢弃上一题的自定义草稿。
                  pending={input_transition.visible_question}
                  // 离场内容仍挂载，只让前台提问卡片响应 Esc。
                  active={main_active && pending_question !== null}
                  title_ref={input_transition.title_ref}
                />
              )}
            </div>
            <div
              ref={input_transition.composer_slot_ref}
              className="agent-page__composer-slot"
              inert={input_transition.locked || undefined}
            >
              <AgentComposer
                placeholder={t(
                  show_empty_project_placeholder
                    ? "agent_page.input.empty_project_placeholder"
                    : "agent_page.input.placeholder",
                )}
                language_control={
                  <AgentLanguageControl
                    locked={composer_locked}
                    disconnected={unavailable_reason === "disconnected"}
                  />
                }
                ref={composer_ref}
                locked={composer_locked}
                disabled={viewing_subagent}
                skills={skills}
                instructions={instructions}
                state={controls.state}
                stop_disabled={workspace_apply_running}
                compacting={compacting}
                unavailable_reason={unavailable_reason}
                command={controls.command}
                can_continue_queue={can_continue_queue}
                queue_full={queue_full}
                context={subagent !== null ? subagent.context : controls.context}
                usage={subagent !== null ? subagent.usage : controls.usage}
                model_selection={effective_model_selection}
                input_state={input}
                on_files={handle_files}
                on_send={submit_message}
                on_agent_model_select={change_agent_model_selection}
                on_stop={stop}
              />
            </div>
          </div>
        </div>
      </div>
      <AppConfirmDialog
        open={pending_thinking_off_action !== null}
        description={t("agent_page.confirm.thinking_off")}
        submitting={
          pending_thinking_off_action?.kind === "select_model"
            ? effective_model_selection.updating
            : controls.command === "send"
        }
        onConfirm={confirm_pending_thinking_off_action}
        onClose={close_pending_thinking_off_action}
      />
      <AppConfirmDialog
        open={fork_round_id !== null}
        description={t("agent_page.confirm.fork")}
        submitting={controls.command === "fork"}
        confirmDisabled={history_disabled}
        onConfirm={async () => {
          if (fork_round_id === null) return;
          try {
            await agent_actions.forkRound(fork_round_id);
            set_fork_round_id(null);
          } catch (error) {
            show_command_error(error, "app.feedback.modify_failed");
          }
        }}
        onClose={() => set_fork_round_id(null)}
      />
    </div>
  );
}
