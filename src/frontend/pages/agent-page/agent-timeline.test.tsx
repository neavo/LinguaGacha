import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_blob: async () => new Blob([], { type: "image/png" }),
}));
import { uploaded_file } from "../../../test/agent-upload-fixture";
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
      params === undefined ? key : `${key}:${Object.values(params).join(",")}`,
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

type ScrollMetrics = {
  top: number;
  height: number;
  viewport: number;
};

/** 模拟可测几何，并按浏览器规则夹取滚动位置。 */
function install_scroll_metrics(target: HTMLElement, metrics: ScrollMetrics): void {
  Object.defineProperties(target, {
    scrollHeight: { configurable: true, get: () => metrics.height },
    clientHeight: { configurable: true, get: () => metrics.viewport },
    scrollTop: {
      configurable: true,
      get: () => metrics.top,
      set: (value: number) => {
        metrics.top = Math.max(0, Math.min(value, metrics.height - metrics.viewport));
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
  const on_add_annotation = vi.fn();
  const write_clipboard = vi.fn(async (_text: string) => undefined);

  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: write_clipboard },
    });
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    vi.useRealTimers();
    container?.remove();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    root = null;
    container = null;
    on_edit.mockReset();
    on_continue.mockReset();
    on_compact.mockReset();
    on_add_annotation.mockReset();
    write_clipboard.mockReset();
    vi.unstubAllGlobals();
  });

  /** 复用同一 root，确保模态选择和思考详情状态跨增量保留。 */
  async function render_timeline(
    entries: readonly AgentEntry[],
    follow_reset_revision = 0,
  ): Promise<HTMLDivElement> {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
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
              on_add_annotation={on_add_annotation}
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

  /** 只读取当前工具页签，避免隐藏编辑器的内容混入断言。 */
  function get_tool_dialog_text(): string | undefined {
    const active_scope =
      document.body.querySelector<HTMLButtonElement>('button[role="tab"][data-active]')
        ?.textContent === "agent_page.tool.output"
        ? "output"
        : "input";
    return (
      document.body.querySelector(
        `[role="dialog"] .cm-content[aria-label="agent_page.tool.${active_scope}"]`,
      )?.textContent ?? undefined
    );
  }

  /** 按结构比较当前工具载荷，忽略编辑器的 JSON 排版。 */
  function get_tool_dialog_json(): unknown {
    return JSON.parse(get_tool_dialog_text() ?? "");
  }

  it("历史消息展开同名引用，文件菜单复制原路径", async () => {
    const text =
      '@file("E:/原稿/a.md") @workspace_file("章节/a.md") @upload_file("uploads/ref.png")';
    const view = await render_timeline([user_entry("user-1", text, "success", 0, 1)]);
    const tokens = [...view.querySelectorAll<HTMLElement>(".agent-mention-token")];
    expect(tokens.map(({ textContent }) => textContent)).toEqual([
      '@file("原稿/a.md")',
      '@workspace_file("章节/a.md")',
      '@upload_file("ref.png")',
    ]);
    await act(async () =>
      tokens[0]!.dispatchEvent(
        new MouseEvent("contextmenu", {
          button: 2,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent === "app.action.delete")).toBe(false);
    expect(document.querySelector('[role="separator"]')).toBeNull();
    await act(async () =>
      items.find((item) => item.textContent === "agent_page.link.copy")!.click(),
    );
    expect(write_clipboard).toHaveBeenLastCalledWith("E:/原稿/a.md");
  });

  it("steer user 显示在当前轮次中但不建立轮次操作或尾标", async () => {
    const steer: AgentEntry = {
      kind: "user_message",
      id: "user-steer",
      delivery: "steer",
      text: "立即补充",
      status: "success",
      createdAt: 2_000,
      endedAt: 2_000,
    };
    const view = await render_timeline([
      user_entry("user-round", "开始", "success", 0, 4_000),
      assistant_entry("assistant-first", "处理中", "success", 1_000),
      steer,
      assistant_entry("assistant-final", "完成", "success", 3_000),
    ]);

    const steer_message = [...view.querySelectorAll<HTMLElement>(".agent-message--user")].find(
      (message) => message.textContent === "立即补充",
    );
    const steer_frame = steer_message?.closest(".agent-message-frame");
    expect(steer_message).toBeDefined();
    expect(steer_frame?.querySelector(".agent-message-actions")).toBeNull();
    expect(view.querySelectorAll(".agent-round-footer")).toHaveLength(1);
  });

  it("各状态轮次的中间与最终助手正文均可创建批注", async () => {
    const entries = (["success", "error", "stopped", "running"] as const).flatMap(
      (status, index) => [
        user_entry(
          `user-${status}`,
          "开始",
          status,
          index * 4_000,
          status === "running" ? null : (index + 1) * 4_000,
        ),
        assistant_entry(`middle-${status}`, `${status} 中间回复`, "success", index * 4_000 + 1_000),
        assistant_entry(`last-${status}`, `${status} 最终回复`, status, index * 4_000 + 2_000),
      ],
    );
    const view = await render_timeline(entries);
    const messages = view.querySelectorAll(".agent-message--assistant");
    const replies = entries.filter((entry) => entry.kind === "assistant_message");
    for (const [index, reply] of replies.entries()) {
      const range = document.createRange();
      range.selectNodeContents(messages[index]!);
      await act(async () => {
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      const button = document.querySelector<HTMLButtonElement>('[role="toolbar"] button');
      expect(button).not.toBeNull();
      await act(async () => button!.click());
      expect(document.querySelector("blockquote")?.textContent).toBe(reply.parts[0].text);
      await act(async () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
      );
    }
  });

  it("历史输入均可编辑，助手修订与继续入口只属于最新失败轮次", async () => {
    const view = await render_timeline([
      user_entry("user-old-error", "旧任务", "error", 0, 2_000),
      assistant_entry("assistant-old-error", "旧部分结果", "error", 1_000),
      user_entry("user-error", "最新任务", "error", 3_000, 5_000),
      assistant_entry("assistant-error", "最新部分结果", "error", 4_000),
    ]);
    const assistants = view.querySelectorAll(".agent-message--assistant");
    const continue_entries = view.querySelectorAll<HTMLButtonElement>(".agent-continue-entry");
    const footers = view.querySelectorAll(".agent-round-footer");
    const error = continue_entries[0];
    const latest_assistant = assistants[1];
    const latest_footer = footers[1];
    if (error === undefined || latest_assistant === undefined || latest_footer === undefined) {
      throw new Error("缺少失败轮次结构");
    }

    expect(continue_entries).toHaveLength(1);
    expect(
      latest_assistant.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      error.compareDocumentPosition(latest_footer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(error.textContent).toContain("app.feedback.model_request_failed");
    expect(error.textContent).toContain("agent_page.action.continue");
    await act(async () => error.click());
    expect(on_continue).toHaveBeenCalledOnce();
    const edits = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].filter((button) => button.textContent === "agent_page.action.edit");
    expect(latest_footer.querySelector("button")).toBeNull();
    for (const button of edits) await act(async () => button.click());
    expect(on_edit.mock.calls.map(([entry]) => entry.id)).toEqual([
      "user-old-error",
      "user-error",
      "assistant-error",
    ]);
  });

  it("成功轮次只允许修改最终助手回复，状态行不提供回合重试", async () => {
    const view = await render_timeline([
      user_entry("user-1", "开始", "success", 0, 4_000),
      assistant_entry("assistant-intermediate", "准备调用工具", "success", 1_000),
      tool_entry("tool-1", "test_tool", "success", "{}", 2_000),
      assistant_entry("assistant-final", "最终结果", "success", 3_000),
    ]);
    const edits = [
      ...view.querySelectorAll<HTMLButtonElement>(
        ".agent-message-frame--assistant .agent-message-actions button",
      ),
    ].filter((button) => button.textContent === "agent_page.action.edit");
    expect(edits).toHaveLength(1);
    await act(async () => edits[0]!.click());
    expect(on_edit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "assistant-final", kind: "assistant_message" }),
    );
    expect(view.querySelector(".agent-continue-entry")).toBeNull();
    expect(view.querySelector(".agent-round-footer button")).toBeNull();
  });

  it("流式输出不显示复制或修改操作", async () => {
    const view = await render_timeline([
      user_entry("user-running", "处理中", "running", 0, null),
      assistant_entry("assistant-running", "部分输出", "running", 1_000),
    ]);

    expect(view.querySelectorAll(".agent-message-actions")).toHaveLength(0);
  });

  it("复制失败通过通知说明结果，按钮继续提供复制入口", async () => {
    push_toast.mockClear();
    write_clipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const view = await render_timeline([
      user_entry("copy-failed", "复制正文", "success", 0, 2_000),
    ]);
    const button = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].find((item) => item.textContent === "agent_page.action.copy")!;
    await act(async () => button.click());
    expect(push_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.copy_failed",
      expect.any(Error),
    );
    expect(button.textContent).toBe("agent_page.action.copy");
  });

  it("输入与输出正文都可复制并显示完成反馈", async () => {
    const input = '输入正文 @file("E:/原稿/a.md") @skill("missing")';
    const view = await render_timeline([
      user_entry("user-copy", input, "success", 0, 2_000),
      assistant_entry("assistant-copy", "输出正文", "success", 1_000),
    ]);
    const copy_buttons = [
      ...view.querySelectorAll<HTMLButtonElement>(".agent-message-actions button"),
    ].filter((button) => button.textContent === "agent_page.action.copy");
    expect(copy_buttons).toHaveLength(2);

    await act(async () => copy_buttons[0]?.click());
    await vi.waitFor(() => expect(copy_buttons[0]?.textContent).toBe("agent_page.action.copied"));
    expect(write_clipboard).toHaveBeenCalledWith(input);

    await act(async () => copy_buttons[1]?.click());
    await vi.waitFor(() => expect(copy_buttons[1]?.textContent).toBe("agent_page.action.copied"));
    expect(write_clipboard).toHaveBeenLastCalledWith("输出正文");
  });

  it("压缩诊断与 round 恢复各自显示", async () => {
    const round = [
      user_entry("user-error", "继续检查", "error", 0, 2_000),
      assistant_entry("assistant-error", "部分结果", "error", 1_000),
    ];
    const view = await render_timeline([
      ...round,
      { kind: "context_compaction", createdAt: null, id: "old-compaction", status: "error" },
      { kind: "context_compaction", createdAt: null, id: "compaction-1", status: "error" },
    ]);
    expect(view.querySelector('.agent-process-entry [role="status"]')?.textContent).toContain(
      "agent_page.compaction.error",
    );
    const retries = view.querySelectorAll<HTMLButtonElement>(
      "button.agent-process-entry:not([aria-haspopup])",
    );
    expect(retries).toHaveLength(1);
    await act(async () => retries[0]?.click());
    expect(on_compact).toHaveBeenCalledOnce();
    await act(async () => {
      timeline_store.update([
        { kind: "context_compaction", createdAt: null, id: "retry", status: "running" },
      ]);
      timeline_store.notify();
    });
    expect(view.querySelector("button.agent-process-entry:not([aria-haspopup])")).toBeNull();
    const continue_button = view.querySelector<HTMLButtonElement>(".agent-continue-entry");
    expect(continue_button?.textContent).toContain("app.feedback.model_request_failed");
    await act(async () => continue_button?.click());
    expect(on_continue).toHaveBeenCalledOnce();
  });

  it("运行工具逐秒计时，模态按同 id 更新且不抢切输出", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(8_001);
    const view = await render_timeline(
      round_entries([
        tool_entry(
          "tool-1",
          "read_skill",
          "running",
          null,
          1,
          '{"name":"sample","path":"aaa/bbb.md"}',
        ),
      ]),
    );
    const tool = view.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(tool?.textContent).toBe("read_skill · sample\\aaa\\bbb.md · 8s");
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(tool?.textContent).toBe("read_skill · sample\\aaa\\bbb.md · 9s");
    await act(async () => tool?.click());
    expect(get_tool_dialog_json()).toEqual({ name: "sample", path: "aaa/bbb.md" });

    await render_timeline(
      round_entries(
        [
          tool_entry(
            "tool-1",
            "read_skill",
            "success",
            '{"scope":"output"}',
            1,
            '{"name":"sample","path":"aaa/bbb.md"}',
          ),
        ],
        "success",
      ),
    );
    expect(get_tool_dialog_json()).toEqual({ name: "sample", path: "aaa/bbb.md" });
    const output_tab = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ].find((button) => button.textContent === "agent_page.tool.output");
    await act(async () => output_tab?.click());
    expect(get_tool_dialog_json()).toEqual({ scope: "output" });
    expect(
      view.querySelector('button[aria-haspopup="dialog"] .agent-status-mark--success'),
    ).not.toBeNull();
  });

  it("并行工具用状态灯与可访问名称保留独立状态语义", async () => {
    const view = await render_timeline(
      round_entries([
        tool_entry("tool-running", "workspace_run", "running", null, 1),
        tool_entry("tool-success", "test_tool", "success", "{}", 2),
        tool_entry("tool-error", "read_skill", "error", "工具不存在", 3),
        tool_entry("tool-stopped", "workspace_apply", "stopped", null, 4),
      ]),
    );
    for (const [status, label] of [
      ["running", "agent_page.status.running"],
      ["success", "agent_page.status.success"],
      ["error", "agent_page.status.error"],
      ["stopped", "agent_page.status.stopped"],
    ] as const) {
      const mark = view.querySelector<HTMLElement>(
        `button[aria-haspopup="dialog"] .agent-status-mark--${status}[role="img"]`,
      );
      expect(mark?.getAttribute("aria-label")).toBe(label);
    }
  });

  it("运行中的思考块上滚后保留阅读位置并退出跟随", async () => {
    let follow_reset_revision = 0;
    // 复用条目身份，让追加正文经过真实的跟随状态更新。
    const render_thinking = (text: string) =>
      render_timeline(
        round_entries([
          assistant_parts_entry("assistant-1", [{ kind: "thinking", text }], "running", 1),
        ]),
        follow_reset_revision,
      );
    const view = await render_thinking("检查术语\n逐项核对");
    const thinking = view.querySelector<HTMLElement>(".agent-thinking-entry");
    const viewport = thinking?.querySelector<HTMLDivElement>(".agent-thinking-entry__viewport");
    if (thinking === null || viewport === null || viewport === undefined) {
      throw new Error("缺少思考块");
    }
    expect(thinking.dataset.open).toBe("true");
    const toggle = thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(viewport.getAttribute("tabindex")).toBe("0");

    const scroll = { top: 240, height: 480, viewport: 240 };
    install_scroll_metrics(viewport, scroll);
    follow_reset_revision += 1;
    await render_thinking("检查术语\n逐项核对");

    scroll.top = 80;
    await act(async () => viewport.dispatchEvent(new Event("scroll")));
    scroll.height = 640;
    await render_thinking("检查术语\n逐项核对完成\n继续检查语境\n再检查一项");
    expect(scroll.top).toBe(80);
  });

  it("普通历史详情首次打开与重新渲染都保留阅读位置", async () => {
    const history_entries = round_entries(
      [
        assistant_parts_entry(
          "assistant-history",
          [{ kind: "thinking", text: "历史思考" }],
          "success",
          1,
        ),
      ],
      "success",
    );
    const view = await render_timeline(history_entries);
    const thinking = view.querySelector<HTMLElement>(".agent-thinking-entry");
    const viewport = thinking?.querySelector<HTMLElement>(".agent-thinking-entry__viewport");
    if (thinking === null || viewport === null || viewport === undefined) {
      throw new Error("缺少历史思考块");
    }
    const scroll = { top: 40, height: 480, viewport: 240 };
    install_scroll_metrics(viewport, scroll);

    await act(async () =>
      thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );
    expect(thinking.dataset.open).toBe("true");
    expect(thinking.querySelector("[role='region']")?.getAttribute("aria-hidden")).toBe("false");
    expect(scroll.top).toBe(40);

    await act(async () =>
      thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );
    await render_timeline(history_entries);
    expect(scroll.top).toBe(40);

    await act(async () =>
      thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );
    expect(scroll.top).toBe(40);
  });

  it("未手动操作的思考结束后自动关闭且不影响后续正文", async () => {
    vi.useFakeTimers();
    const view = await render_timeline(
      round_entries([
        assistant_parts_entry(
          "assistant-1",
          [{ kind: "thinking", text: "检查术语" }],
          "running",
          1,
        ),
      ]),
    );
    const thinking = view.querySelector<HTMLElement>(".agent-thinking-entry");
    if (thinking === null) throw new Error("缺少思考块");

    await render_timeline(
      round_entries([
        assistant_parts_entry(
          "assistant-1",
          [
            { kind: "thinking", text: "检查术语完成" },
            { kind: "text", text: "结论" },
          ],
          "running",
          1,
        ),
      ]),
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking.dataset.open).toBeUndefined();
    expect(view.querySelector(".agent-markdown")?.textContent).toBe("结论");
  });

  it("思考块上滚后完成也不自动收缩", async () => {
    vi.useFakeTimers();
    const active_entries = round_entries([
      assistant_parts_entry("assistant-1", [{ kind: "thinking", text: "检查术语" }], "running", 1),
    ]);
    const view = await render_timeline(active_entries);
    const thinking = view.querySelector<HTMLElement>(".agent-thinking-entry");
    const viewport = thinking?.querySelector<HTMLElement>(".agent-thinking-entry__viewport");
    if (thinking === null || viewport === null || viewport === undefined) {
      throw new Error("缺少思考块");
    }
    const scroll = { top: 0, height: 480, viewport: 240 };
    install_scroll_metrics(viewport, scroll);
    await render_timeline(active_entries, 1);

    scroll.top = 80;
    await act(async () => viewport.dispatchEvent(new Event("scroll")));

    await render_timeline(
      round_entries([
        assistant_parts_entry(
          "assistant-1",
          [
            { kind: "thinking", text: "检查术语完成" },
            { kind: "text", text: "完成" },
          ],
          "running",
          1,
        ),
      ]),
      1,
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking.dataset.open).toBe("true");
  });

  it("用户手动开合优先且历史思考不启动自动收缩", async () => {
    vi.useFakeTimers();
    const view = await render_timeline(
      round_entries([
        assistant_parts_entry(
          "assistant-manual",
          [{ kind: "thinking", text: "人工检查" }],
          "running",
          1,
        ),
      ]),
    );
    const thinking = view.querySelector<HTMLElement>(".agent-thinking-entry");
    if (thinking === null) throw new Error("缺少思考块");
    await act(async () =>
      thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );

    await render_timeline(
      round_entries([
        assistant_parts_entry(
          "assistant-manual",
          [
            { kind: "thinking", text: "人工检查完成" },
            { kind: "text", text: "完成" },
          ],
          "running",
          1,
        ),
      ]),
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking.dataset.open).toBeUndefined();
    await act(async () =>
      thinking.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(thinking.dataset.open).toBe("true");

    await render_timeline(
      round_entries(
        [
          assistant_parts_entry(
            "assistant-history",
            [{ kind: "thinking", text: "历史思考" }],
            "success",
            2,
          ),
        ],
        "success",
      ),
    );
    const history = view.querySelector<HTMLElement>(".agent-thinking-entry");
    if (history === null) throw new Error("缺少历史思考块");
    expect(history.dataset.open).toBeUndefined();
    await act(async () =>
      history.querySelector<HTMLButtonElement>(".agent-thinking-entry__toggle")?.click(),
    );
    await act(async () => vi.runOnlyPendingTimers());
    expect(history.dataset.open).toBe("true");
    expect(history.querySelector("pre")?.textContent).toBe("历史思考");
  });

  it("按后端顺序渲染工具摘要并只在唯一模态挂载当前输出", async () => {
    const view = await render_timeline([
      user_entry("user-1", '请用 @skill("glossary-audit")\n查询', "success", 0, 2_000),
      assistant_entry("assistant-1", "准备查询", "success", 1000),
      tool_entry(
        "tool-1",
        "workspace_run",
        "success",
        '{"items":[{"item_id":1,"src":"Alice"}]}',
        1500,
      ),
      tool_entry("tool-2", "read_skill", "error", "工具不存在", 1800),
      assistant_entry("assistant-2", "查询完成", "success", 2000),
    ]);
    const visible_text = view.textContent ?? "";
    expect(visible_text.indexOf("准备查询")).toBeLessThan(visible_text.indexOf("workspace_run"));
    expect(visible_text.indexOf("workspace_run")).toBeLessThan(visible_text.indexOf("read_skill"));
    const tools = view.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(tools[0]?.textContent).not.toContain("Alice");
    expect(tools[1]?.querySelector(".agent-status-mark--error")?.getAttribute("aria-label")).toBe(
      "agent_page.status.error",
    );
    expect(view.querySelector("pre")).toBeNull();
    await act(async () => tools[0]?.click());
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(get_tool_dialog_text()).toContain('"src": "Alice"');
    expect(view.querySelector(".agent-message__user-text")?.textContent).toBe(
      '请用 @skill("glossary-audit")\n查询',
    );
    expect(view.querySelector(".agent-round-footer")?.textContent).toContain("2s");
  });
});

/** 补入轮次起点，使条目分组和耗时经过真实时间线投影。 */
function round_entries(
  entries: readonly AgentEntry[],
  status: AgentEntryStatus = "running",
): AgentEntry[] {
  return [
    user_entry("user-current", "开始", status, 0, status === "running" ? null : 2_000),
    ...entries,
  ];
}

/** 构造已进入轮次的用户消息，附件使用会话快照格式。 */
function user_entry(
  id: string,
  text: string,
  status: AgentEntryStatus,
  createdAt: number,
  endedAt: number | null,
  images: string[] = [],
) {
  return {
    kind: "user_message" as const,
    id,
    delivery: "round" as const,
    averageTokensPerSecond: null,
    text: [text, ...images.map((id) => '@image("' + uploaded_file(id).path + '")')].join(" "),
    status,
    createdAt,
    endedAt,
  };
}

/** 纯文本场景复用分段消息夹具。 */
function assistant_entry(id: string, text: string, status: AgentEntryStatus, createdAt: number) {
  return assistant_parts_entry(id, [{ kind: "text", text }], status, createdAt);
}

/** 保留分段结构供正文、思考和媒体渲染场景组合。 */
function assistant_parts_entry(
  id: string,
  parts: AgentAssistantMessageParts,
  status: AgentEntryStatus,
  createdAt: number,
) {
  return {
    kind: "assistant_message" as const,
    id,
    parts,
    status,
    createdAt,
  };
}

/** 夹具遵循状态与输出的联合类型，避免测试不可出现的快照。 */
function tool_entry(
  id: string,
  toolName: string,
  status: AgentToolEntry["status"],
  output: string | null,
  createdAt: number,
  input = "{}",
): AgentToolEntry {
  const base = {
    kind: "tool_call" as const,
    id,
    toolName,
    input,
    imageCount: 0,
    createdAt,
    endedAt: null,
  };
  if (status === "running" || status === "stopped") {
    if (output !== null) throw new Error("开放或停止工具不得携带输出");
    return { ...base, status, output: null };
  }
  if (output === null) throw new Error("成功或失败工具必须携带输出");
  return { ...base, status, output: [output] };
}
