import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentToolEntry } from "@shared/agent";
import type { AgentSubagentSnapshot } from "@shared/agent-subagent";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import type {
  AgentChatStore,
  AgentTransportState,
} from "@frontend/app/session/agent/agent-chat-store";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { useAgentFollowLatest } from "./agent-scroll";
import { AgentSubagentViewport } from "./agent-subagent-view";
import { AgentSubagentSessionStore, type AgentSubagentSession } from "./use-agent-subagent";

const api_blob_mock = vi.hoisted(() => vi.fn());

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_blob: api_blob_mock,
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

class NoopResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** 轻量视口包装器，聚焦验证 `AgentSubagentViewport` 本身的渲染与交互契约。 */
function ViewportHarness(props: { session: AgentSubagentSession }) {
  const conversation_ref = useRef<HTMLElement | null>(null);
  const follow = useAgentFollowLatest(true);
  return (
    <AgentSubagentViewport
      session={props.session}
      skills={[]}
      conversation_ref={conversation_ref}
      follow_latest={follow.following}
      follow_reset_revision={0}
      follow_content={follow.follow_content}
      scroll_to_end={follow.scroll_to_end}
      on_scroll={follow.handle_scroll}
    />
  );
}

describe("AgentSubagentViewport", () => {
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

  /** 构造仅含视口依赖切片（controls.transport 与 run_output）的最小 Store 替身。 */
  function create_store(initial_transport: AgentTransportState = "ready") {
    let controls = { transport: initial_transport };
    const control_listeners = new Set<() => void>();
    const run_output = {};
    const store = {
      get_chat_id: () => "chat-1",
      get_controls: () => controls,
      subscribe_controls: (listener: () => void) => {
        control_listeners.add(listener);
        return () => control_listeners.delete(listener);
      },
      get_run_output: () => run_output,
      subscribe_run_output: () => () => {},
    } as unknown as AgentChatStore;
    const set_transport = (next: AgentTransportState) => {
      controls = { transport: next };
      for (const listener of control_listeners) listener();
    };
    return { store, set_transport };
  }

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

  const running_prompt: AgentEntry = {
    kind: "user_message",
    id: "sub:42:prompt",
    delivery: "round",
    text: "请审查第 3 章术语",
    createdAt: 1000,
    status: "running",
    endedAt: null,
    averageTokensPerSecond: null,
  };

  const finished_prompt: AgentEntry = {
    kind: "user_message",
    id: "sub:42:prompt",
    delivery: "round",
    text: "请审查第 3 章术语",
    createdAt: 1000,
    status: "success",
    endedAt: 5000,
    averageTokensPerSecond: 72.5,
  };

  const build_snapshot = (entries: AgentEntry[]): AgentSubagentSnapshot => ({
    chatId: "chat-1",
    model: { id: "agent", thinkingLevel: "HIGH" },
    context: { tokens: 12_000, compactable: false },
    usage: { input: 8_000, output: 1_500, cacheRead: 2_000, cacheWrite: 0 },
    tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 61.25 },
    entries,
  });

  async function mount_view(store: AgentChatStore, session: AgentSubagentSession) {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <AgentChatStoreContext.Provider value={store}>
              <ViewportHarness session={session} />
            </AgentChatStoreContext.Provider>
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
    return { container: host };
  }

  it("渲染复制操作、实时与终态回合速度（断线隐藏假速度）及带 subagentId 的工具图片弹窗", async () => {
    const session_store = new AgentSubagentSessionStore();
    session_store.apply_snapshot(build_snapshot([running_prompt, tool_entry]));
    const session: AgentSubagentSession = {
      id: "42",
      store: session_store,
      ...session_store.read_state(),
      retry: vi.fn(),
    };
    const { store, set_transport } = create_store("ready");
    const { container } = await mount_view(store, session);

    // 1. 运行中展示实时速度与委派指令复制按钮。
    expect(container.querySelector(".agent-round-footer")?.textContent).toContain("61.25 T/S");
    expect(
      container.querySelector(".agent-message-frame--user .agent-message-actions"),
    ).not.toBeNull();

    // 2. 高频指标刷新速度数字，助手正文定稿后显示复制按钮。
    await act(async () => {
      session_store.apply_metrics({
        context: { tokens: 18_000, compactable: false },
        usage: { input: 10_000, output: 2_400, cacheRead: 3_000, cacheWrite: 0 },
        tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 84.5 },
      });
      session_store.apply_stream_event({
        type: "upsert",
        entry: {
          kind: "assistant_message",
          id: "sub:42:assistant:1",
          parts: [{ kind: "text", text: "已核对 12 条术语" }],
          status: "success",
          createdAt: 1500,
        },
      });
    });
    expect(container.querySelector(".agent-round-footer")?.textContent).toContain("84.50 T/S");
    expect(
      container.querySelector(".agent-message-frame--assistant .agent-message-actions"),
    ).not.toBeNull();

    // 3. 传输断开时隐藏实时速度，避免残留冻结假值；恢复后继续显示。
    await act(async () => set_transport("disconnected"));
    expect(container.querySelector(".agent-round-footer")?.textContent).not.toContain("T/S");
    await act(async () => set_transport("ready"));
    expect(container.querySelector(".agent-round-footer")?.textContent).toContain("84.50 T/S");

    // 4. 点击带图工具行打开只读详情弹窗，图片接口传递 subagentId=42。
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

    // 5. 回合结算后底栏切换展示持久化均速。
    await act(async () => {
      session_store.apply_stream_event({ type: "upsert", entry: finished_prompt });
    });
    expect(container.querySelector(".agent-round-footer")?.textContent).toContain("72.50 T/S");
  });

  it("失败态展示错误重试入口并回调 session.retry", async () => {
    const session_store = new AgentSubagentSessionStore();
    session_store.set_load_state("error");
    const retry = vi.fn();
    const session: AgentSubagentSession = {
      id: "42",
      store: session_store,
      ...session_store.read_state(),
      retry,
    };
    const { store } = create_store("ready");
    const { container } = await mount_view(store, session);

    const retry_btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("重试"),
    )!;
    await act(async () => retry_btn.click());
    expect(retry).toHaveBeenCalledOnce();
  });
});
