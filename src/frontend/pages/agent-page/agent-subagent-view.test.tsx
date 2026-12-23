import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentToolEntry } from "@shared/agent";
import type { AgentSubagentSnapshot, AgentSubagentSummary } from "@shared/agent-subagent";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import type {
  AgentChatStore,
  AgentSubagentStreamEvent,
} from "@frontend/app/session/agent/agent-chat-store";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentSubagentView } from "./agent-subagent-view";

const api_blob_mock = vi.hoisted(() => vi.fn());
const file_action_run = vi.hoisted(() => vi.fn(async () => {}));
const push_error_toast = vi.hoisted(() => vi.fn());

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_blob: api_blob_mock,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast,
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("./use-agent-file-action", () => ({
  useAgentFileAction: () => ({ pending: false, run: file_action_run }),
}));

class NoopResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("AgentSubagentView", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  let original_create_object_url: typeof URL.createObjectURL;
  let original_revoke_object_url: typeof URL.revokeObjectURL;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    original_create_object_url = URL.createObjectURL;
    original_revoke_object_url = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:subagent-tool-image");
    URL.revokeObjectURL = vi.fn();
    api_blob_mock.mockReset().mockResolvedValue(new Blob(["img"], { type: "image/png" }));
    file_action_run.mockReset().mockResolvedValue(undefined);
    push_error_toast.mockReset();
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
    URL.createObjectURL = original_create_object_url;
    URL.revokeObjectURL = original_revoke_object_url;
    vi.unstubAllGlobals();
  });

  function create_store(options: {
    read_subagent: ReturnType<typeof vi.fn<(id: string) => Promise<AgentSubagentSnapshot>>>;
    subagents?: readonly AgentSubagentSummary[];
  }) {
    const subagent_listeners = new Set<(event: AgentSubagentStreamEvent) => void>();
    const summary_listeners = new Set<() => void>();
    const skills_slice = { skills: [] };
    let subagents_slice: readonly AgentSubagentSummary[] = options.subagents ?? [];
    const run_output_slice = {};
    const store = {
      get_chat_id: () => "chat-1",
      subscribe_controls: () => () => {},
      get_skills: () => skills_slice,
      subscribe_skills: () => () => {},
      get_subagents: () => subagents_slice,
      subscribe_subagents: (listener: () => void) => {
        summary_listeners.add(listener);
        return () => summary_listeners.delete(listener);
      },
      get_run_output: () => run_output_slice,
      subscribe_run_output: () => () => {},
      read_subagent: options.read_subagent,
      subscribe_subagent_events: (_id: string, listener: (e: AgentSubagentStreamEvent) => void) => {
        subagent_listeners.add(listener);
        return () => subagent_listeners.delete(listener);
      },
    } as unknown as AgentChatStore;
    const emit = (event: AgentSubagentStreamEvent) => {
      for (const listener of subagent_listeners) listener(event);
    };
    const set_subagents = (next: readonly AgentSubagentSummary[]) => {
      subagents_slice = next;
      for (const listener of summary_listeners) listener();
    };
    return { store, emit, set_subagents };
  }

  const summary: AgentSubagentSummary = {
    id: "42",
    toolEntryId: "tool:1:call-1",
    persona: "rin",
    workDir: "work/subagents/rin-1",
    status: "running",
    createdAt: 1000,
    endedAt: null,
    activity: "workspace_run",
  };

  const tool_entry: AgentToolEntry = {
    kind: "tool_call",
    id: "sub:42:tool:1:t1",
    toolName: "workspace_run",
    input: JSON.stringify({ script: "console.log(1)" }),
    output: [JSON.stringify({ ok: true })],
    imageCount: 1,
    status: "success",
    createdAt: 1100,
    endedAt: 1300,
  };

  const initial_entries: AgentEntry[] = [
    {
      kind: "user_message",
      id: "sub:42:prompt",
      delivery: "round",
      text: "请审查第 3 章术语",
      createdAt: 1000,
      status: "success",
      endedAt: 1000,
      averageTokensPerSecond: null,
    },
    tool_entry,
  ];

  async function mount_view(store: AgentChatStore, on_back = vi.fn()) {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <AgentChatStoreContext.Provider value={store}>
              <AgentSubagentView chat_id="chat-1" subagent_id="42" active on_back={on_back} />
            </AgentChatStoreContext.Provider>
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
    return { container: host, on_back };
  }

  it("按需拉取只读时间线，支持流式增量、resync 重拉、工作目录打开与子代理工具图片弹窗", async () => {
    const read_subagent = vi
      .fn<(id: string) => Promise<AgentSubagentSnapshot>>()
      .mockResolvedValueOnce({ chatId: "chat-1", subagent: summary, entries: initial_entries })
      .mockResolvedValueOnce({
        chatId: "chat-1",
        subagent: { ...summary, status: "success", endedAt: 2000, activity: null },
        entries: [
          ...initial_entries,
          {
            kind: "assistant_message",
            id: "sub:42:assistant:2",
            parts: [{ kind: "text", text: "重同步后的终稿结论" }],
            status: "success",
            createdAt: 1900,
          },
        ],
      });
    const { store, emit } = create_store({ read_subagent, subagents: [summary] });
    const { container, on_back } = await mount_view(store);

    await vi.waitFor(() => {
      expect(container.querySelector(".agent-subagent-view__workdir-text")?.textContent).toBe(
        summary.workDir,
      );
      expect(container.textContent).toContain("请审查第 3 章术语");
    });

    // 1. 流式推送新增助手条目应实时渲染到时间线。
    await act(async () => {
      emit({
        type: "upsert",
        entry: {
          kind: "assistant_message",
          id: "sub:42:assistant:1",
          parts: [{ kind: "text", text: "已核对 12 条术语" }],
          status: "running",
          createdAt: 1500,
        },
      });
    });
    expect(container.textContent).toContain("已核对 12 条术语");

    // 2. 点击子代理内带图工具行弹出只读详情弹窗，并向图片接口传递 subagentId=42。
    const tool_button = container.querySelector<HTMLButtonElement>(
      ".agent-process-entry--interactive",
    )!;
    await act(async () => tool_button.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    });
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(3);
    await act(async () => tabs[2]!.click());
    await vi.waitFor(() => {
      expect(api_blob_mock).toHaveBeenCalledWith(
        expect.stringContaining("subagentId=42"),
        expect.any(AbortSignal),
      );
    });

    // 3. 点击专属工作目录按钮触发目录打开动作，点击返回触发 on_back。
    const workdir_btn = container.querySelector<HTMLButtonElement>(
      ".agent-subagent-view__workdir",
    )!;
    await act(async () => workdir_btn.click());
    expect(file_action_run).toHaveBeenCalledWith({
      path: expect.stringContaining("work/subagents/rin-1"),
    });

    const back_btn = container.querySelector<HTMLButtonElement>(
      ".agent-subagent-view__left button",
    )!;
    await act(async () => back_btn.click());
    expect(on_back).toHaveBeenCalledOnce();

    // 4. 收到 resync 事件后静默重新拉取最新快照。
    await act(async () => emit({ type: "resync" }));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("重同步后的终稿结论");
    });
    expect(read_subagent).toHaveBeenCalledTimes(2);
  });

  it("首次拉取失败展示错误态并可重试恢复", async () => {
    const read_subagent = vi
      .fn<(id: string) => Promise<AgentSubagentSnapshot>>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ chatId: "chat-1", subagent: summary, entries: initial_entries });
    const { store } = create_store({ read_subagent });
    const { container } = await mount_view(store);

    await vi.waitFor(() => {
      expect(push_error_toast).toHaveBeenCalledOnce();
    });
    const retry_btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("重试"),
    )!;
    await act(async () => retry_btn.click());

    await vi.waitFor(() => {
      expect(container.textContent).toContain("请审查第 3 章术语");
    });
    expect(read_subagent).toHaveBeenCalledTimes(2);
  });

  it("运行中子代理结算后被移出最新批次，头部仍保持终态不倒流回运行中", async () => {
    const read_subagent = vi
      .fn<(id: string) => Promise<AgentSubagentSnapshot>>()
      .mockResolvedValueOnce({ chatId: "chat-1", subagent: summary, entries: initial_entries });
    const { store, set_subagents } = create_store({ read_subagent, subagents: [summary] });
    const { container } = await mount_view(store);

    await vi.waitFor(() => {
      expect(container.querySelector('.status-mark[data-tone="running"]')).not.toBeNull();
    });

    await act(async () => {
      set_subagents([{ ...summary, status: "success", endedAt: 4000, activity: null }]);
    });
    expect(container.querySelector('.status-mark[data-tone="success"]')).not.toBeNull();

    // 新批次清空或替换 subagents 后，不得回退到初始拉取时的 running 快照。
    await act(async () => {
      set_subagents([]);
    });
    expect(container.querySelector('.status-mark[data-tone="success"]')).not.toBeNull();
    expect(container.querySelector('.status-mark[data-tone="running"]')).toBeNull();
  });
});
