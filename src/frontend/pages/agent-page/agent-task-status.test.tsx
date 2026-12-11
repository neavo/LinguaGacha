import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchTaskSummaryDisplay } from "@frontend/features/batch-task/batch-task-display";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentTaskStatus } from "./agent-task-status";

type MockBatchTaskSession = {
  summary: BatchTaskSummaryDisplay;
  metrics: {
    kind: "translation" | null;
    completion_percent: number | null;
  };
  open_task_detail_sheet: () => void;
};

const session_state = vi.hoisted(() => ({
  current: undefined as MockBatchTaskSession | undefined,
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "zh-CN" }),
}));
vi.mock("@frontend/app/session/batch-task/batch-task-session-context", () => ({
  useBatchTaskSession: () => session_state.current!,
}));

/** 构造无活跃批量任务的默认会话替身。 */
function create_idle_session(): MockBatchTaskSession {
  return {
    summary: {
      status_text: "翻译中",
      speed_text: null,
      tone: "neutral",
      detail_tooltip_text: "点击查看详情",
    },
    metrics: { kind: null, completion_percent: null },
    open_task_detail_sheet: vi.fn(),
  };
}

/** 派发鼠标移入事件以触发 Base UI 的悬停提示。 */
async function hover(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
  });
}

/** 派发鼠标移出事件以收起提示。 */
async function leave(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    target.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true, pointerType: "mouse" }));
  });
}

describe("AgentTaskStatus", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    session_state.current = create_idle_session();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.restoreAllMocks();
  });

  /** 在共享提示上下文中挂载状态位组件。 */
  async function render_status(props: { doing: string | null; running: boolean }): Promise<void> {
    await act(async () =>
      root?.render(
        <TooltipProvider delay={0}>
          <AgentTaskStatus {...props} />
        </TooltipProvider>,
      ),
    );
  }

  it("无活跃批量任务时按 doing 渲染状态条，悬停展示完整文本提示并在移出后收起", async () => {
    await render_status({ doing: null, running: false });
    expect(container!.firstElementChild).toBeNull();

    const full_text = "正在核对第 12 章长对话术语一致性并整理待回写条目清单";
    await render_status({ doing: full_text, running: true });

    const status = container!.querySelector<HTMLElement>('.agent-doing[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.textContent).toContain(full_text);

    await hover(status!);
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe(full_text);

    await leave(status!);
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("批量任务活跃时由摘要卡片占位并可打开详情，不显示 doing 状态条", async () => {
    const open_detail = vi.fn();
    session_state.current = {
      summary: {
        status_text: "翻译中",
        speed_text: "1.80 KT/S",
        tone: "success",
        detail_tooltip_text: "点击查看详情",
      },
      metrics: { kind: "translation", completion_percent: 45 },
      open_task_detail_sheet: open_detail,
    };

    await render_status({ doing: "核对术语表", running: true });

    expect(container!.querySelector(".agent-doing")).toBeNull();
    const summary_button = container!.querySelector<HTMLButtonElement>(
      "button.agent-translation-status",
    );
    expect(summary_button).not.toBeNull();

    await act(async () => summary_button!.click());
    expect(open_detail).toHaveBeenCalledOnce();
  });
});
