import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentContextCompactionEntry as CompactionEntry, AgentToolEntry } from "@shared/agent";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import type { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { AgentContextCompactionEntry, AgentToolEntryButton } from "./agent-process-entry";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

async function render_entry(children: ReactNode): Promise<HTMLDivElement> {
  if (!container) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  }
  await act(async () => root?.render(children));
  return container;
}

it("压缩耗时沿用起始时间并随终态释放时钟，仅最新失败项可点击重试", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(105_000);
  const on_compact = vi.fn();
  const base: CompactionEntry = {
    kind: "context_compaction",
    id: "c1",
    status: "running",
    createdAt: 100_000,
  };

  const view = await render_entry(
    <AgentContextCompactionEntry
      key={base.id}
      entry={base}
      latest
      compact_available
      on_compact={on_compact}
    />,
  );
  const elapsed = () => view.querySelector(".agent-process-entry__elapsed")?.textContent;
  expect(elapsed()).toBe(" · 5s");
  await act(async () => vi.advanceTimersByTime(2_000));
  expect(elapsed()).toBe(" · 7s");

  await render_entry(
    <>
      <AgentContextCompactionEntry
        entry={{ ...base, id: "old", status: "error", createdAt: null }}
        latest={false}
        compact_available
        on_compact={on_compact}
      />
      <AgentContextCompactionEntry
        entry={{ ...base, id: "failed", status: "error", createdAt: null }}
        latest
        compact_available
        on_compact={on_compact}
      />
    </>,
  );
  expect(vi.getTimerCount()).toBe(0);
  expect(view.querySelectorAll("button")).toHaveLength(1);
  await act(async () => view.querySelector<HTMLButtonElement>("button")!.click());
  expect(on_compact).toHaveBeenCalledOnce();

  await render_entry(
    <AgentContextCompactionEntry
      entry={{ ...base, id: "failed", status: "error", createdAt: null }}
      latest
      compact_available={false}
      on_compact={on_compact}
    />,
  );
  expect(view.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
});

it("运行工具仅显示归属自己的最新输出，终态沿用回执耗时并释放时钟", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(105_000);
  const output = { "tool-a": { entryId: "tool-a", stdout: "", stderr: "", line: "处理 3/10" } };
  const store = {
    get_run_output: () => output,
    subscribe_run_output: () => () => {},
    get_subagents: () => [],
    subscribe_subagents: () => () => {},
  } as unknown as AgentChatStore;
  const make_tool = (id: string, patch: Partial<AgentToolEntry> = {}): AgentToolEntry =>
    ({
      kind: "tool_call",
      id,
      toolName: "workspace_run",
      input: "{}",
      imageCount: 0,
      status: "running",
      output: null,
      createdAt: 100_000,
      endedAt: null,
      ...patch,
    }) as AgentToolEntry;

  const view = await render_entry(
    <AgentChatStoreContext.Provider value={store}>
      <AgentToolEntryButton entry={make_tool("tool-a")} on_open={vi.fn()} />
      <AgentToolEntryButton entry={make_tool("tool-b")} on_open={vi.fn()} />
    </AgentChatStoreContext.Provider>,
  );
  expect(
    [...view.querySelectorAll(".agent-process-entry__detail")].map((n) => n.textContent),
  ).toEqual([" · 处理 3/10"]);
  expect(view.querySelector(".agent-process-entry__elapsed")?.textContent).toMatch(/\b5s$/);

  await render_entry(
    <AgentChatStoreContext.Provider value={store}>
      <AgentToolEntryButton
        entry={make_tool("tool-a", {
          status: "success",
          output: [],
          endedAt: 107_000,
          imageCount: 1,
        })}
        on_open={vi.fn()}
      />
    </AgentChatStoreContext.Provider>,
  );
  expect(view.querySelector(".agent-process-entry__elapsed")?.textContent).toMatch(/\b7s$/);
  expect(view.querySelector("button")?.getAttribute("aria-label")).toContain(
    "agent_page.image.title",
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("subagent 工具行订阅运行动态，点击直达只读子代理回调而非普通工具弹窗", async () => {
  const store = {
    get_run_output: () => ({}),
    subscribe_run_output: () => () => {},
    get_subagents: () => [
      {
        id: "7",
        toolEntryId: "tool:1:sub-1",
        persona: "yuzu" as const,
        workDir: "work/subagents/yuzu-1",
        status: "running" as const,
        createdAt: 100_000,
        endedAt: null,
        activity: "workspace_run · 检索中",
      },
    ],
    subscribe_subagents: () => () => {},
  } as unknown as AgentChatStore;
  const on_open = vi.fn();
  const on_open_subagent = vi.fn();
  const entry: AgentToolEntry = {
    kind: "tool_call",
    id: "tool:1:sub-1",
    toolName: "subagent",
    input: '{"prompt":"核对"}',
    imageCount: 0,
    status: "running",
    output: null,
    createdAt: 100_000,
    endedAt: null,
    subagent: { id: "7", persona: "yuzu", workDir: "work/subagents/yuzu-1" },
  };

  const view = await render_entry(
    <AgentChatStoreContext.Provider value={store}>
      <AgentToolEntryButton entry={entry} on_open={on_open} on_open_subagent={on_open_subagent} />
    </AgentChatStoreContext.Provider>,
  );
  expect(view.querySelector(".agent-process-entry__detail")?.textContent).toBe(
    " · workspace_run · 检索中",
  );
  await act(async () => view.querySelector<HTMLButtonElement>("button")!.click());
  expect(on_open_subagent).toHaveBeenCalledExactlyOnceWith("7");
  expect(on_open).not.toHaveBeenCalled();
});
