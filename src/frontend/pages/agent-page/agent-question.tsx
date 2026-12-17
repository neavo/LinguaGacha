import { Badge } from "@frontend/widgets/badge/badge";
import { badge_class_name } from "@frontend/widgets/badge/badge-styles";
import {
  type JSX,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ArrowRight, CircleQuestionMark, X } from "lucide-react";
import type { AgentPendingQuestion } from "@shared/agent";
import {
  AGENT_QUESTION_DEFAULT_OPTION_INDEX,
  type AgentQuestionCountdownSnapshot,
} from "@frontend/app/session/agent/agent-question-countdown";
import {
  useAgentQuestionCountdown,
  useAgentChatActions,
} from "@frontend/app/session/agent/agent-chat-context";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@frontend/widgets/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AppButton } from "@frontend/widgets/app-button";
import { CountdownRing } from "@frontend/widgets/countdown-ring/countdown-ring";
import {
  get_shortcut_aria_keys,
  is_element_text_editing_target,
} from "@frontend/widgets/interactions/keyboard-shortcuts";
import { ShortcutTooltipRow } from "@frontend/widgets/interactions/shortcut-kbd";

const OPEN_OVERLAY_SELECTOR =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]):not([data-closed])';

/** 菜单打开时焦点可以留在触发器上，因此按文档查找仍可交互的浮层。 */
function has_open_overlay(): boolean {
  for (const overlay of document.querySelectorAll(OPEN_OVERLAY_SELECTOR)) {
    if (overlay.closest("[inert], [hidden]") === null) return true;
  }
  return false;
}

/** 输入法组字和带修饰键的操作交给当前输入目标。 */
function is_plain_key(event: KeyboardEvent, key: "Enter" | "Escape"): boolean {
  return (
    event.key === key &&
    !event.isComposing &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

/** 提问卡片按问题身份挂载，独立订阅倒计时并处理键盘与指针输入。 */
export function AgentQuestionCard({
  pending,
  active,
  title_ref,
}: {
  pending: AgentPendingQuestion;
  active: boolean;
  title_ref?: RefObject<HTMLHeadingElement | null>;
}): JSX.Element {
  const { t } = useI18n();
  const countdown = useAgentQuestionCountdown();
  const { setQuestionFocused, resolveQuestion } = useAgentChatActions();
  const title_id = useId();
  const description_id = useId();
  const custom_input_id = useId();
  const custom_input_ref = useRef<HTMLInputElement | null>(null);
  const [custom_text, set_custom_text] = useState("");
  const custom_value = custom_text.trim();
  const can_submit = custom_value !== "";
  const cancel_label = t("app.action.cancel");
  const current_countdown = countdown?.id === pending.id ? countdown : null; // 离场卡片只显示自己的倒计时。
  const { id, question } = pending;

  // 切页卸载也释放焦点；身份校验由 Store 承担，旧卡片不会恢复新问题的计时。
  useEffect(() => () => setQuestionFocused(id, false), [id, setQuestionFocused]);

  /** 取消按钮与 `Esc` 提交相同的回答。 */
  const cancel = (): void => {
    void resolveQuestion(id, { kind: "cancel" });
  };

  /** 点击与回车共用答案校验，提交互斥和倒计时停止由会话状态处理。 */
  const submit_custom_answer = (): void => {
    if (can_submit) void resolveQuestion(id, { kind: "custom", text: custom_value });
  };

  /** 输入框先失焦，上层浮层与其他编辑器保留各自的 Esc 行为。 */
  const handle_escape = useEffectEvent((event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.repeat || !is_plain_key(event, "Escape")) return;
    if (has_open_overlay()) return;
    const input = custom_input_ref.current;
    if (input !== null && event.target === input) {
      event.preventDefault();
      input.blur();
      return;
    }
    if (event.target instanceof Element && is_element_text_editing_target(event.target)) return;
    event.preventDefault();
    cancel();
  });

  useEffect(() => {
    if (!active) return;
    // 在 Tooltip 拦截 Esc 前处理卡片快捷键。
    window.addEventListener("keydown", handle_escape, true);
    return () => window.removeEventListener("keydown", handle_escape, true);
  }, [active]);

  return (
    <section
      className="agent-operation-surface agent-question"
      aria-labelledby={title_id}
      aria-describedby={question.description === undefined ? undefined : description_id}
    >
      <header className="agent-question__header">
        <div className="agent-question__heading">
          <div className="agent-question__title-line">
            <CircleQuestionMark className="agent-question__title-icon" aria-hidden="true" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <h2
                    id={title_id}
                    ref={title_ref}
                    tabIndex={-1}
                    className="agent-question__prompt"
                  />
                }
              >
                {question.prompt}
              </TooltipTrigger>
              <TooltipContent>{question.prompt}</TooltipContent>
            </Tooltip>
          </div>
          {question.description === undefined ? null : (
            <Tooltip>
              <TooltipTrigger
                render={<div id={description_id} className="agent-question__description" />}
              >
                {question.description}
              </TooltipTrigger>
              <TooltipContent>{question.description}</TooltipContent>
            </Tooltip>
          )}
        </div>
        <div className="agent-question__header-actions">
          <Tooltip>
            <TooltipTrigger
              render={
                <AppButton
                  type="button"
                  className="agent-question-icon agent-question__cancel"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={cancel_label}
                  aria-keyshortcuts={get_shortcut_aria_keys("cancel")}
                  onClick={cancel}
                >
                  <X aria-hidden="true" />
                </AppButton>
              }
            />
            <TooltipContent>
              <ShortcutTooltipRow label={cancel_label} shortcut="cancel" />
            </TooltipContent>
          </Tooltip>
        </div>
      </header>
      <div className="agent-question__options">
        {question.options.map((option, index) => (
          <AgentQuestionOptionRow
            key={option.id}
            ordinal={index + 1}
            label={option.label}
            countdown={index === AGENT_QUESTION_DEFAULT_OPTION_INDEX ? current_countdown : null}
            onClick={() => void resolveQuestion(id, { kind: "option", optionId: option.id })}
          />
        ))}
        <div className="agent-question-custom">
          <label
            className={badge_class_name("neutral", "agent-question-badge")}
            htmlFor={custom_input_id}
          >
            {t("agent_page.question.custom")}
          </label>
          <InputGroup className="agent-question-custom__field">
            <InputGroupInput
              ref={custom_input_ref}
              id={custom_input_id}
              value={custom_text}
              placeholder={t("agent_page.question.custom_placeholder")}
              onFocus={() => setQuestionFocused(id, true)}
              onBlur={() => setQuestionFocused(id, false)}
              onChange={(event) => set_custom_text(event.target.value)}
              onKeyDown={(event) => {
                if (!is_plain_key(event.nativeEvent, "Enter")) return;
                event.preventDefault();
                submit_custom_answer();
              }}
            />
            <InputGroupAddon>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      className="agent-question-icon agent-question-custom__submit"
                      disabled={!can_submit}
                      aria-label={t("app.action.confirm")}
                      aria-keyshortcuts="Enter"
                      // 保持输入框焦点，点击发送不会先恢复零秒计时。
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={submit_custom_answer}
                    >
                      <ArrowRight aria-hidden="true" />
                    </InputGroupButton>
                  }
                />
                <TooltipContent>
                  <ShortcutTooltipRow label={t("app.action.confirm")} shortcut="submit" />
                </TooltipContent>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
        </div>
      </div>
    </section>
  );
}

/** 选项行统一承载序号、标签和默认项的倒计时环。 */
function AgentQuestionOptionRow({
  ordinal,
  label,
  countdown,
  onClick,
}: {
  ordinal: number;
  label: string;
  countdown: AgentQuestionCountdownSnapshot;
  onClick: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const remaining_label =
    countdown === null
      ? null
      : t("agent_page.question.remaining", {
          time: format_remaining_time(countdown.remainingSeconds),
        });
  const arrow = <ArrowRight className="agent-question-action__arrow" aria-hidden="true" />;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" onClick={onClick} className="agent-question-action" />}
      >
        <Badge className="agent-question-badge" aria-hidden="true">
          {ordinal}
        </Badge>
        <span className="agent-question-action__label">{label}</span>
        {countdown === null ? (
          <span className="agent-question-icon agent-question-action__icon" aria-hidden="true">
            {arrow}
          </span>
        ) : (
          <CountdownRing
            className="agent-question-action__icon"
            remaining_percent={countdown.remainingPercent}
          >
            {arrow}
            <span className="sr-only">{remaining_label}</span>
          </CountdownRing>
        )}
      </TooltipTrigger>
      <TooltipContent>
        <span>
          {label}
          {remaining_label === null ? null : (
            <>
              <br />
              {remaining_label}
            </>
          )}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/** 倒计时固定为便于快速扫读的分秒格式。 */
function format_remaining_time(remaining_seconds: number): string {
  const minutes = Math.floor(remaining_seconds / 60)
    .toString()
    .padStart(2, "0");
  const seconds = (remaining_seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}
