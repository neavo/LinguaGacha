import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPendingQuestion } from "@shared/agent";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentQuestionCard } from "./agent-question";
import type { AgentQuestionCountdownSnapshot } from "@frontend/app/session/agent/agent-question-countdown";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
  }),
}));

const session = vi.hoisted(() => ({
  countdown: null as AgentQuestionCountdownSnapshot,
  actions: { resolveQuestion: vi.fn(), setQuestionFocused: vi.fn() },
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", () => ({
  useAgentQuestionCountdown: () => session.countdown,
  useAgentChatActions: () => session.actions,
}));

const pending: AgentPendingQuestion = {
  id: "question-1",
  question: {
    prompt: "选择处理范围",
    description: "选择最符合本次任务的范围",
    options: [
      { id: "safe", label: "安全范围" },
      { id: "all", label: "完整范围" },
    ],
  },
};

describe("AgentQuestionCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    session.countdown = null;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function render_question(): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider delay={0}>
          <AgentQuestionCard pending={pending} active />
        </TooltipProvider>,
      ),
    );
  }

  const press_esc = (target: HTMLElement = document.body, opts?: KeyboardEventInit) =>
    act(async () =>
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...opts }),
      ),
    );

  const set_input = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("支持固定选项提交、悬停倒计时更新、自定义输入（焦点暂停、阻断空/IME/Shift+Enter、Enter 裁剪提交）及取消", async () => {
    vi.useFakeTimers();
    const { resolveQuestion } = session.actions;
    session.countdown = { id: pending.id, remainingSeconds: 60, remainingPercent: 20 };
    await render_question();

    const actions = [...container.querySelectorAll<HTMLButtonElement>(".agent-question-action")];
    expect(actions[0]!.querySelector(".countdown-ring")).not.toBeNull();
    expect(actions[1]!.querySelector(".countdown-ring")).toBeNull();

    await act(async () => {
      actions[0]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toContain("01:00");
    session.countdown = { id: pending.id, remainingSeconds: 59, remainingPercent: 19 };
    await render_question();
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toContain("00:59");

    await act(async () => actions[0]!.click());
    expect(resolveQuestion).toHaveBeenCalledWith(pending.id, { kind: "option", optionId: "safe" });

    resolveQuestion.mockClear();
    const input = container.querySelector<HTMLInputElement>("input")!;
    const confirm = container.querySelector<HTMLButtonElement>(
      'button[aria-label="app.action.confirm"]',
    )!;
    await act(async () => input.focus());
    expect(session.actions.setQuestionFocused).toHaveBeenLastCalledWith(pending.id, true);

    // 空文本、IME、Shift+Enter 均不提交
    await set_input(input, "   ");
    expect(confirm.disabled).toBe(true);
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await set_input(input, "  按章节处理  ");
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    expect(resolveQuestion).not.toHaveBeenCalled();

    // Enter 裁剪首尾空白提交；确认按钮 pointerdown 阻止移焦
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(resolveQuestion).toHaveBeenCalledExactlyOnceWith(pending.id, {
      kind: "custom",
      text: "按章节处理",
    });

    const pd = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    await act(async () => confirm.dispatchEvent(pd));
    expect(pd.defaultPrevented).toBe(true);

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="app.action.cancel"]')!.click(),
    );
    expect(resolveQuestion).toHaveBeenLastCalledWith(pending.id, { kind: "cancel" });

    await act(async () => root.render(null));
    expect(session.actions.setQuestionFocused).toHaveBeenLastCalledWith(pending.id, false);
  });

  it("Esc 分级处理：先交浮层/编辑器/自定义输入失焦，放行退出中浮层与悬停提示并触发取消", async () => {
    vi.useFakeTimers();
    const { resolveQuestion } = session.actions;
    await render_question();

    // 1. 自定义输入框先失焦（忽略 IME 与长按 repeat）
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => input.focus());
    await press_esc(input, { isComposing: true });
    expect(document.activeElement).toBe(input);
    await press_esc(input);
    expect(document.activeElement).not.toBe(input);
    await press_esc(document.body, { repeat: true });
    expect(resolveQuestion).not.toHaveBeenCalled();

    // 2. 其他编辑器或打开中的 menu 优先吃掉 Esc；inert/关闭中浮层放行
    const overlay = document.body.appendChild(document.createElement("div"));
    overlay.innerHTML =
      '<div><div role="menu"></div></div><div role="dialog" data-closed></div><div class="cm-editor"></div>';
    try {
      await press_esc();
      expect(resolveQuestion).not.toHaveBeenCalled();

      overlay.firstElementChild!.setAttribute("inert", "");
      await press_esc(overlay.querySelector<HTMLElement>(".cm-editor")!);
      expect(resolveQuestion).not.toHaveBeenCalled();
      await press_esc();
      expect(resolveQuestion).toHaveBeenCalledExactlyOnceWith(pending.id, { kind: "cancel" });
    } finally {
      overlay.remove();
    }

    // 3. 取消按钮 tooltip 打开时按一次 Esc 即取消提问
    resolveQuestion.mockClear();
    const cancel = container.querySelector<HTMLButtonElement>(
      'button[aria-label="app.action.cancel"]',
    )!;
    await act(async () => {
      cancel.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    await press_esc(cancel);
    expect(resolveQuestion).toHaveBeenCalledExactlyOnceWith(pending.id, { kind: "cancel" });
  });
});
