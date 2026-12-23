import type { JSX, ReactNode, Ref } from "react";
import { ArrowUp, BadgeHelp, LoaderCircle, Square, WifiOff } from "lucide-react";
import type { ModelSelectionInput } from "@shared/model-selection";
import {
  AGENT_INPUT_QUEUE_LIMIT,
  type AgentChatStatus,
  type AgentContextSnapshot,
  type AgentUsageSnapshot,
  type AgentMessageInput,
  type AgentSkillSnapshot,
} from "@shared/agent";
import type { AgentCommand, AgentInputState } from "@frontend/app/session/agent/agent-chat-context";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import type { ModelSelectionController } from "@frontend/features/model-selection/use-model-selection";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import { ShortcutTooltipRow } from "@frontend/widgets/interactions/shortcut-kbd";
import { AgentMessageEditor, type AgentMessageEditorHandle } from "./agent-message-editor";
import { AgentComposerModelControls } from "./agent-composer-model-controls";
import type { AgentMentionInstruction } from "./agent-mention";

const AGENT_HELP_URL = "https://github.com/neavo/LinguaGacha/wiki";

export type AgentComposerHandle = AgentMessageEditorHandle;
type AgentUnavailableReason = "restoring" | "runtime_busy" | "settling" | "disconnected";
type AgentComposerProps = {
  placeholder: string;
  ref?: Ref<AgentComposerHandle>;
  locked?: boolean;
  disabled?: boolean; // 只读视图下整块禁用输入与全部操作栏，保留主对话草稿和模型用量悬浮提示
  language_control: ReactNode;
  skills: readonly AgentSkillSnapshot[];
  instructions?: readonly AgentMentionInstruction[];
  state: AgentChatStatus; // 同一会话状态决定发送与停止收尾的可用性
  stop_disabled: boolean; // 当前原子阶段只禁用 stop，不锁定草稿编辑
  compacting: boolean;
  unavailable_reason: AgentUnavailableReason | null;
  command: AgentCommand;
  can_continue_queue: boolean;
  queue_full: boolean;
  context: AgentContextSnapshot;
  usage: AgentUsageSnapshot;
  model_selection: ModelSelectionController;
  input_state: AgentInputState;
  on_files: (files: readonly File[]) => void;
  on_send: (message: AgentMessageInput) => void;
  on_agent_model_select: (change: ModelSelectionInput) => boolean;
  on_stop: () => Promise<void>;
};

/** 命令不可用原因同时驱动禁用态和提示，禁止平行布尔量产生矛盾组合。 */
const AGENT_UNAVAILABLE_REASON_KEYS = Object.freeze({
  restoring: "agent_page.unavailable.restoring",
  disconnected: "agent_page.error.connection",
  runtime_busy: "agent_page.unavailable.runtime_busy",
  settling: "agent_page.unavailable.settling",
} satisfies Readonly<Record<AgentUnavailableReason, LocaleKey>>);

/** 主输入只组合编辑器与任务操作；运行态不锁定模型设置和指令入口。 */
export function AgentComposer(props: AgentComposerProps): JSX.Element {
  const { t } = useI18n();
  const open_external_link = useExternalLink();
  const disabled = props.disabled === true; // 只读视图整块视觉与交互禁用
  const locked = props.locked === true || disabled; // 统一驱动按钮与编辑交互锁定
  const { command, compacting } = props;
  const running = props.state !== "idle";
  const stopping = props.state === "stopping";
  const unavailable_reason = stopping ? "settling" : props.unavailable_reason;
  // 停止只占用主按钮，仍允许编辑草稿。
  const submitting_input =
    command === "send" ||
    command === "continue" ||
    command === "revise" ||
    command === "queue_update";
  const editor_read_only = locked || submitting_input;
  const submit_command_active = submitting_input || command === "stop";
  return (
    <AgentMessageEditor
      placeholder={props.placeholder}
      ref={props.ref}
      on_files={props.on_files}
      read_only={editor_read_only}
      disabled={disabled}
      skills={props.skills}
      instructions={props.instructions}
      input_state={props.input_state}
      on_submit={props.on_send}
      render_actions={({ has_content, uploads_pending }, add_file, open_instructions) => {
        const continuing_queue = props.can_continue_queue && !running && !locked;
        // 主按钮只表达稳定动作：运行中有内容发送、空内容停止，暂停队列统一继续。
        const has_input = has_content || uploads_pending;
        const stop_action = running && !has_input && !locked;
        // 满队列只阻止会新增输入的动作；停止、保存和编辑不受容量提示影响。
        const queue_full_for_submit =
          props.queue_full && has_content && ((running && !locked) || continuing_queue);
        let submit_label_key: LocaleKey = "agent_page.action.send";
        const can_submit =
          !locked &&
          unavailable_reason === null &&
          command === null &&
          !uploads_pending &&
          (has_content || continuing_queue) &&
          !queue_full_for_submit;
        const can_stop = !stopping && !props.stop_disabled && command === null;
        if (queue_full_for_submit) submit_label_key = "agent_page.queue.full";
        else if (continuing_queue) submit_label_key = "agent_page.action.continue";
        else if (stopping) submit_label_key = "agent_page.unavailable.settling";
        else if (running && has_input) submit_label_key = "agent_page.action.send";
        else if (compacting) submit_label_key = "agent_page.compaction.running";
        else if (running && props.stop_disabled) submit_label_key = "agent_page.action.applying";
        else if (stop_action) submit_label_key = "agent_page.action.stop";
        const contextual_submit_label = queue_full_for_submit
          ? t("agent_page.queue.full", {
              count: AGENT_INPUT_QUEUE_LIMIT.toString(),
              limit: AGENT_INPUT_QUEUE_LIMIT.toString(),
            })
          : t(submit_label_key);

        return {
          can_submit,
          actions: (
            <>
              {add_file}
              {unavailable_reason === "disconnected" ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="agent-composer__connection-status" role="status">
                        <WifiOff className="size-4 shrink-0" aria-hidden="true" />
                        <span className="truncate">{t("agent_page.error.connection")}</span>
                      </span>
                    }
                  />
                  <TooltipContent>{t("agent_page.error.connection")}</TooltipContent>
                </Tooltip>
              ) : null}
              <AgentComposerModelControls
                locked={locked}
                controller={props.model_selection}
                context_tokens={props.context.tokens}
                usage={props.usage}
                on_agent_model_select={props.on_agent_model_select}
              />
              {props.language_control}
              {open_instructions}
              <AppButton
                type="button"
                size="sm"
                variant="ghost"
                disabled={locked}
                onClick={() => void open_external_link(AGENT_HELP_URL)}
              >
                <BadgeHelp aria-hidden="true" />
                <span>{t("agent_page.action.help")}</span>
              </AppButton>
            </>
          ),
          submit: (
            <Tooltip>
              {/* 外层触发器在按钮禁用 pointer events 时仍可承接悬停。 */}
              <TooltipTrigger
                render={
                  <span className="agent-composer__submit-shell">
                    <AppButton
                      className="agent-composer__submit"
                      type={stop_action ? "button" : "submit"}
                      size="icon-sm"
                      onClick={stop_action ? () => void props.on_stop() : undefined}
                      disabled={stop_action ? !can_stop : !can_submit}
                      aria-label={contextual_submit_label}
                      aria-busy={submit_command_active || uploads_pending || undefined}
                      aria-keyshortcuts={stop_action ? undefined : "Enter"}
                    >
                      {stopping ||
                      (compacting && stop_action) ||
                      submit_command_active ||
                      uploads_pending ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : stop_action ? (
                        <Square aria-hidden="true" />
                      ) : (
                        <ArrowUp aria-hidden="true" />
                      )}
                    </AppButton>
                  </span>
                }
              />
              <TooltipContent className="flex-col items-stretch gap-1 whitespace-nowrap">
                {stop_action ? (
                  <p>{contextual_submit_label}</p>
                ) : (
                  <>
                    <ShortcutTooltipRow
                      label={t(
                        continuing_queue ? "agent_page.action.continue" : "agent_page.action.send",
                      )}
                      shortcut="submit"
                    />
                    {unavailable_reason !== null ? (
                      <p>{t(AGENT_UNAVAILABLE_REASON_KEYS[unavailable_reason])}</p>
                    ) : queue_full_for_submit ? (
                      <p>{contextual_submit_label}</p>
                    ) : null}
                    {!editor_read_only ? (
                      <ShortcutTooltipRow
                        label={t("agent_page.input.newline")}
                        shortcut="newline"
                      />
                    ) : null}
                  </>
                )}
              </TooltipContent>
            </Tooltip>
          ),
        };
      }}
    />
  );
}
