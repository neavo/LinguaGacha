import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentPendingDecision,
  AgentQuestionResponse,
  AgentWriteApprovalDecision,
} from "@shared/agent";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentDecision } from "./agent-decision";
import type { AgentDecisionCountdownSnapshot } from "@frontend/app/session/agent/agent-decision-countdown";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
  }),
}));

const session = vi.hoisted(() => ({
  countdown: null as AgentDecisionCountdownSnapshot,
  actions: { resolveQuestion: vi.fn(), resolveWriteApproval: vi.fn(), setQuestionFocused: vi.fn() },
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", () => ({
  useAgentDecisionCountdown: () => session.countdown,
  useAgentChatActions: () => session.actions,
}));

const make_question = (): AgentPendingDecision => ({
  kind: "question",
  id: "question-1",
  question: {
    prompt: "选择处理范围",
    description: "选择最符合本次任务的范围",
    options: [
      { id: "safe", label: "安全范围" },
      { id: "all", label: "完整范围" },
    ],
  },
});

const make_write = (): AgentPendingDecision => ({
  kind: "write_approval",
  id: "apply-1",
  summary: {
    items: 12,
    glossary: 3,
    textPreserve: 1,
    preReplacement: 0,
    postReplacement: 0,
    files: 6,
    knowledge: 0,
    prompts: 0,
  },
});

describe("AgentDecision", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    session.actions.setQuestionFocused.mockReset();
    session.countdown = null;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function render_decision(
    decision: AgentPendingDecision,
    on_q: (r: AgentQuestionResponse) => void = () => undefined,
    on_w: (d: AgentWriteApprovalDecision) => void = () => undefined,
  ): Promise<void> {
    session.actions.resolveQuestion.mockImplementation(on_q);
    session.actions.resolveWriteApproval.mockImplementation(on_w);
    session.countdown ??= { id: decision.id, remainingSeconds: 300, remainingPercent: 100 };
    await act(async () =>
      root.render(
        <TooltipProvider delay={0}>
          <AgentDecision decision={decision} active />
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

  it("支持固定选项提交、自定义输入（焦点暂停倒计时、阻断空/IME/Shift+Enter、Enter 与按钮裁剪提交）及取消", async () => {
    const on_q = vi.fn();
    await render_decision(make_question(), on_q);

    const actions = [...container.querySelectorAll<HTMLButtonElement>(".agent-decision-action")];
    expect(actions[0]!.querySelector(".countdown-ring")).not.toBeNull();
    expect(actions[1]!.querySelector(".countdown-ring")).toBeNull();
    await act(async () => actions[0]!.click());
    expect(on_q).toHaveBeenCalledWith({ kind: "option", optionId: "safe" });

    on_q.mockClear();
    const input = container.querySelector<HTMLInputElement>("input")!;
    const confirm = container.querySelector<HTMLButtonElement>(
      'button[aria-label="app.action.confirm"]',
    )!;
    await act(async () => input.focus());
    expect(session.actions.setQuestionFocused).toHaveBeenLastCalledWith("question-1", true);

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
    expect(on_q).not.toHaveBeenCalled();

    // Enter 裁剪首尾空白提交；确认按钮 pointerdown 阻止移焦
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(on_q).toHaveBeenCalledExactlyOnceWith({ kind: "custom", text: "按章节处理" });

    const pd = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    await act(async () => confirm.dispatchEvent(pd));
    expect(pd.defaultPrevented).toBe(true);

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="app.action.cancel"]')!.click(),
    );
    expect(on_q).toHaveBeenLastCalledWith({ kind: "cancel" });

    await act(async () => root.render(null));
    expect(session.actions.setQuestionFocused).toHaveBeenLastCalledWith("question-1", false);
  });

  it("写入授权展示非零摘要与选项二倒计时，悬停提示实时更新剩余时间", async () => {
    vi.useFakeTimers();
    const on_w = vi.fn();
    const decision = make_write();
    await render_decision(decision, undefined, on_w);

    const actions = [...container.querySelectorAll<HTMLButtonElement>(".agent-decision-action")];
    expect(actions.filter((b) => b.querySelector(".countdown-ring"))).toEqual([actions[1]]);
    expect(
      [...container.querySelectorAll(".agent-write-summary__value")]
        .map((v) => v.textContent)
        .sort(),
    ).toEqual(["1", "12", "3", "6"]);

    await act(async () => {
      actions[1]!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toContain("05:00");
    session.countdown = { id: decision.id, remainingSeconds: 299, remainingPercent: 99 };
    await render_decision(decision, undefined, on_w);
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toContain("04:59");

    await act(async () => actions[1]!.click());
    expect(on_w).toHaveBeenCalledWith("allow_once");
  });

  it("Esc 分级处理：先交浮层/编辑器/自定义输入失焦，放行退出中浮层与悬停提示并触发取消", async () => {
    vi.useFakeTimers();
    const on_q = vi.fn();
    await render_decision(make_question(), on_q);

    // 1. 自定义输入框先失焦（忽略 IME 与长按 repeat）
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => input.focus());
    await press_esc(input, { isComposing: true });
    expect(document.activeElement).toBe(input);
    await press_esc(input);
    expect(document.activeElement).not.toBe(input);
    await press_esc(document.body, { repeat: true });
    expect(on_q).not.toHaveBeenCalled();

    // 2. 其他编辑器或打开中的 menu 优先吃掉 Esc；inert/关闭中浮层放行
    const overlay = document.body.appendChild(document.createElement("div"));
    overlay.innerHTML =
      '<div><div role="menu"></div></div><div role="dialog" data-closed></div><div class="cm-editor"></div>';
    try {
      await press_esc(overlay.querySelector<HTMLElement>(".cm-editor")!);
      await press_esc();
      expect(on_q).not.toHaveBeenCalled();

      overlay.firstElementChild!.setAttribute("inert", "");
      await press_esc();
      expect(on_q).toHaveBeenCalledExactlyOnceWith({ kind: "cancel" });
    } finally {
      overlay.remove();
    }

    // 3. 取消按钮 tooltip 打开时按一次 Esc 即拒绝写入
    const on_w = vi.fn();
    await render_decision(make_write(), undefined, on_w);
    const cancel = container.querySelector<HTMLButtonElement>(
      'button[aria-label="app.action.cancel"]',
    )!;
    await act(async () => {
      cancel.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1);
    });
    await press_esc(cancel);
    expect(on_w).toHaveBeenCalledExactlyOnceWith("reject");
  });
});
