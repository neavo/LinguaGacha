import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_blob: async () => new Blob([], { type: "image/png" }),
}));
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentAssistantMessageParts,
  AgentEntry,
  AgentEntryStatus,
  AgentToolEntry,
} from "@shared/agent";
import { TooltipProvider } from "@frontend/widgets/tooltip";

const push_toast = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_toast,
  push_toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
  }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/session/agent/agent-chat-context")>()),
  useAgentTokenSpeed: () => null,
  useAgentControls: () => ({ transport: "ready" }),
}));

const timeline_session = new AgentChatStore(window.localStorage, () => {});
const timeline_store = timeline_session.timeline;
import { AgentTimeline } from "./agent-timeline";

const user_entry = (
  id: string,
  text: string,
  status: AgentEntryStatus = "success",
  createdAt = 0,
  endedAt: number | null = 2_000,
): AgentEntry => ({
  kind: "user_message",
  id,
  delivery: "round",
  averageTokensPerSecond: null,
  text,
  status,
  createdAt,
  endedAt,
});

const assistant_parts = (
  id: string,
  parts: AgentAssistantMessageParts,
  status: AgentEntryStatus = "success",
  createdAt = 1_000,
): AgentEntry => ({ kind: "assistant_message", id, parts, status, createdAt });

const assistant_entry = (
  id: string,
  text: string,
  status: AgentEntryStatus = "success",
  createdAt = 1_000,
) => assistant_parts(id, [{ kind: "text", text }], status, createdAt);

const tool_entry = (
  id: string,
  toolName: string,
  status: AgentToolEntry["status"],
  output: string | null,
  createdAt: number,
  input = "{}",
): AgentToolEntry =>
  status === "running" || status === "stopped"
    ? {
        kind: "tool_call",
        id,
        toolName,
        input,
        imageCount: 0,
        createdAt,
        endedAt: null,
        status,
        output: null,
      }
    : {
        kind: "tool_call",
        id,
        toolName,
        input,
        imageCount: 0,
        createdAt,
        endedAt: null,
        status,
        output: [output ?? ""],
      };

function install_scroll(
  target: HTMLElement,
  m: { top: number; height: number; viewport: number },
): void {
  Object.defineProperties(target, {
    scrollHeight: { configurable: true, get: () => m.height },
    clientHeight: { configurable: true, get: () => m.viewport },
    scrollTop: {
      configurable: true,
      get: () => m.top,
      set: (v: number) => {
        m.top = Math.max(0, Math.min(v, m.height - m.viewport));
      },
    },
  });
}

describe("AgentTimeline", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const on_edit = vi.fn();
  const on_continue = vi.fn();
  const on_compact = vi.fn();
  const write_clipboard = vi.fn(async (_text: string) => undefined);

  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: write_clipboard },
    });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    vi.useRealTimers();
    container?.remove();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    root = null;
    container = null;
    on_edit.mockReset();
    on_continue.mockReset();
    on_compact.mockReset();
    write_clipboard.mockReset();
    push_toast.mockReset();
  });

  async function render_timeline(
    entries: readonly AgentEntry[],
    follow_reset_revision = 0,
  ): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => {
      timeline_store.replace(entries);
      timeline_store.notify();
      root?.render(
        <AgentChatStoreContext.Provider value={timeline_session}>
          <TooltipProvider>
            <AgentTimeline
              visible_round_ids={timeline_store.read().roundIds}
              compact_available
              on_compact={on_compact}
              follow_reset_revision={follow_reset_revision}
              on_continue={on_continue}
              on_edit={on_edit}
              on_add_annotation={vi.fn()}
              revision_disabled={false}
              continue_disabled={false}
              annotation_disabled={false}
            />
          </TooltipProvider>
        </AgentChatStoreContext.Provider>,
      );
    });
    await act(() => vi.dynamicImportSettled());
    return container;
  }

  it("展开同名引用并支持右键复制路径，steer 插话不建独立轮次操作或尾标", async () => {
    const steer: AgentEntry = {
      kind: "user_message",
      id: "steer-1",
      delivery: "steer",
      text: "立即补充",
      status: "success",
      createdAt: 1_500,
      endedAt: 1_500,
    };
    const view = await render_timeline([
      user_entry(
        "u1",
        '@file("E:/原稿/a.md") @workspace_file("章节/a.md") @upload_file("uploads/ref.png")',
      ),
      assistant_entry("a1", "处理中"),
      steer,
      assistant_entry("a2", "完成"),
    ]);

    const tokens = [...view.querySelectorAll<HTMLElement>(".agent-mention-token")];
    expect(tokens.map((t) => t.textContent)).toEqual([
      '@file("原稿/a.md")',
      '@workspace_file("章节/a.md")',
      '@upload_file("ref.png")',
    ]);
    await act(async () =>
      tokens[0]!.dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }),
      ),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((i) => i.textContent === "agent_page.link.copy")!
        .click(),
    );
    expect(write_clipboard).toHaveBeenCalledWith("E:/原稿/a.md");

    const steer_el = [...view.querySelectorAll<HTMLElement>(".agent-message--user")].find(
      (m) => m.textContent === "立即补充",
    )!;
    expect(
      steer_el.closest(".agent-message-frame")?.querySelector(".agent-message-actions"),
    ).toBeNull();
    expect(view.querySelectorAll(".agent-round-footer")).toHaveLength(1);
  });

  it("编辑/继续权限按轮次状态隔离、流式隐藏操作栏、复制成功反馈与失败弹窗、压缩与回合恢复独立", async () => {
    // 1. 流式不显示操作栏
    const view = await render_timeline([
      user_entry("u-run", "处理中", "running", 0, null),
      assistant_entry("a-run", "部分输出", "running", 1_000),
    ]);
    expect(view.querySelectorAll(".agent-message-actions")).toHaveLength(0);

    // 2. 多轮失败 + 压缩失败：全部 user 可编辑，仅最新轮最终 assistant 可编辑且仅最新轮提供继续
    await render_timeline([
      user_entry("u-old", "旧任务", "error", 0, 2_000),
      assistant_entry("a-old", "旧结果", "error", 1_000),
      user_entry("u-new", "新任务", "error", 3_000, 5_000),
      assistant_entry("a-mid", "中间回复", "success", 3_500),
      assistant_entry("a-new", "新结果", "error", 4_000),
      { kind: "context_compaction", createdAt: null, id: "c-old", status: "error" },
      { kind: "context_compaction", createdAt: null, id: "c-new", status: "error" },
    ]);
    expect(view.querySelectorAll(".agent-continue-entry")).toHaveLength(1);
    await act(async () => view.querySelector<HTMLButtonElement>(".agent-continue-entry")!.click());
    expect(on_continue).toHaveBeenCalledOnce();

    const compact_btns = view.querySelectorAll<HTMLButtonElement>(
      "button.agent-process-entry:not([aria-haspopup])",
    );
    expect(compact_btns).toHaveLength(1);
    await act(async () => compact_btns[0]!.click());
    expect(on_compact).toHaveBeenCalledOnce();

    const edit_btns = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].filter((b) => b.textContent === "agent_page.action.edit");
    for (const b of edit_btns) await act(async () => b.click());
    expect(on_edit.mock.calls.map(([e]) => e.id)).toEqual(["u-old", "u-new", "a-new"]);

    // 3. 复制成功切换文案，失败报告 toast
    const copy_btns = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].filter((b) => b.textContent === "agent_page.action.copy");
    await act(async () => copy_btns[0]!.click());
    await vi.waitFor(() => expect(copy_btns[0]!.textContent).toBe("agent_page.action.copied"));

    write_clipboard.mockRejectedValueOnce(new Error("denied"));
    await act(async () => copy_btns[1]!.click());
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.copy_failed",
      expect.any(Error),
    );
  });

  it("各状态轮次的中间与最终助手正文均可选中批注", async () => {
    const entries = (["success", "error", "stopped", "running"] as const).flatMap((st, i) => [
      user_entry(`u-${st}`, "开始", st, i * 4_000, st === "running" ? null : (i + 1) * 4_000),
      assistant_entry(`m-${st}`, `${st} 中间`, "success", i * 4_000 + 1_000),
      assistant_entry(`l-${st}`, `${st} 最终`, st, i * 4_000 + 2_000),
    ]);
    const view = await render_timeline(entries);
    const nodes = view.querySelectorAll(".agent-message--assistant");
    for (const idx of [0, 3, 7]) {
      const range = document.createRange();
      range.selectNodeContents(nodes[idx]!);
      await act(async () => {
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
      });
      const btn = document.querySelector<HTMLButtonElement>('[role="toolbar"] button');
      expect(btn).not.toBeNull();
      await act(async () => btn!.click());
      expect(document.querySelector("blockquote")?.textContent).toBeTruthy();
      await act(async () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
      );
    }
  });

  it("工具按序渲染状态灯与逐秒计时，唯一模态按同 id 更新不抢切面板", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(8_001);
    const view = await render_timeline([
      user_entry("u1", "开始", "running", 0, null),
      tool_entry("t1", "read_skill", "running", null, 1, '{"name":"sample","path":"a/b.md"}'),
      tool_entry("t2", "read_skill", "error", "缺失", 2),
      tool_entry("t3", "workspace_apply", "stopped", null, 3),
    ]);

    const tools = view.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(tools[0]!.textContent).toBe("read_skill · sample\\a\\b.md · 8s");
    expect(
      tools[1]!.querySelector('.status-mark[data-tone="error"]')?.getAttribute("aria-label"),
    ).toBe("agent_page.status.error");
    expect(
      tools[2]!.querySelector('.status-mark[data-tone="muted"]')?.getAttribute("aria-label"),
    ).toBe("agent_page.status.stopped");

    await act(async () => vi.advanceTimersByTime(1_000));
    expect(tools[0]!.textContent).toBe("read_skill · sample\\a\\b.md · 9s");

    await act(async () => tools[0]!.click());
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.querySelector('[role="dialog"] .cm-content')?.textContent).toContain(
      "a/b.md",
    );

    await render_timeline([
      user_entry("u1", "开始", "success", 0, 2_000),
      tool_entry(
        "t1",
        "read_skill",
        "success",
        '{"scope":"output"}',
        1,
        '{"name":"sample","path":"a/b.md"}',
      ),
    ]);
    // 同 id 完成后保持在当前 input 面板，切 output 看到新结果
    expect(document.body.querySelector('[role="dialog"] .cm-content')?.textContent).toContain(
      "a/b.md",
    );
    const out_tab = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ].find((b) => b.textContent === "agent_page.tool.output")!;
    await act(async () => out_tab.click());
    expect(document.body.querySelector('[role="dialog"] .cm-content')?.textContent).toContain(
      '"scope": "output"',
    );
  });

  it("运行中思考块未操作时结束自动收缩，上滚退出跟随或手动开合均保留用户状态且历史思考保位", async () => {
    vi.useFakeTimers();
    // 1. 未手动操作 -> 思考结束后自动收缩
    const view = await render_timeline([
      user_entry("u1", "开始", "running", 0, null),
      assistant_parts("a1", [{ kind: "thinking", text: "思考中" }], "running", 1),
    ]);
    const thinking = () => view.querySelector<HTMLElement>(".agent-thinking-entry")!;
    expect(thinking().dataset.open).toBe("true");
    await render_timeline([
      user_entry("u1", "开始", "running", 0, null),
      assistant_parts(
        "a1",
        [
          { kind: "thinking", text: "思考完" },
          { kind: "text", text: "结论" },
        ],
        "running",
        1,
      ),
    ]);
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking().dataset.open).toBeUndefined();
    expect(view.querySelector(".agent-markdown")?.textContent).toBe("结论");

    // 2. 运行中上滚退出跟随 -> 追加内容不回底且完成不自动收缩
    await render_timeline(
      [
        user_entry("u2", "开始2", "running", 0, null),
        assistant_parts("a2", [{ kind: "thinking", text: "核对" }], "running", 1),
      ],
      1,
    );
    const vp = thinking().querySelector<HTMLElement>(".agent-thinking-entry__viewport")!;
    const scroll = { top: 240, height: 480, viewport: 240 };
    install_scroll(vp, scroll);
    await act(async () => vp.dispatchEvent(new Event("scroll")));
    scroll.top = 80;
    await act(async () => vp.dispatchEvent(new Event("scroll")));
    scroll.height = 640;
    await render_timeline(
      [
        user_entry("u2", "开始2", "running", 0, null),
        assistant_parts(
          "a2",
          [
            { kind: "thinking", text: "核对完成" },
            { kind: "text", text: "完成" },
          ],
          "running",
          1,
        ),
      ],
      1,
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(scroll.top).toBe(80);
    expect(thinking().dataset.open).toBe("true");

    // 3. 历史思考默认折叠，手动展开后不自动收缩且保留滚动位置
    await render_timeline([
      user_entry("u3", "历史", "success", 0, 2_000),
      assistant_parts("a3", [{ kind: "thinking", text: "历史思考" }], "success", 2),
    ]);
    expect(thinking().dataset.open).toBeUndefined();
    const h_vp = thinking().querySelector<HTMLElement>(".agent-thinking-entry__viewport")!;
    const h_scroll = { top: 40, height: 480, viewport: 240 };
    install_scroll(h_vp, h_scroll);
    await act(async () =>
      thinking().querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")!.click(),
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking().dataset.open).toBe("true");
    expect(h_scroll.top).toBe(40);
  });
});
