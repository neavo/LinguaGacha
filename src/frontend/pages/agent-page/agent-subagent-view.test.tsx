import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentToolEntry } from "@shared/agent";
import type { AgentSubagentSnapshot } from "@shared/agent-subagent";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { useAgentViewport } from "./agent-scroll";
import { AgentSubagentViewport } from "./agent-subagent-view";
import { AgentSubagentSessionStore, type AgentSubagentSession } from "./use-agent-subagent";

const api_blob_mock = vi.hoisted(() => vi.fn());

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_blob: api_blob_mock,
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));

/** 使用对话页相同的滚动入口挂载只读视口。 */
function ViewportHarness(props: { session: AgentSubagentSession }) {
  const viewport = useAgentViewport(props.session.load_state === "ready");
  return <AgentSubagentViewport session={props.session} skills={[]} viewport={viewport} />;
}

describe("AgentSubagentViewport", () => {
  let host: HTMLDivElement;
  let root: Root;
  let chat: AgentChatStore;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    chat = new AgentChatStore(window.localStorage, vi.fn());
    vi.spyOn(chat, "get_chat_id").mockReturnValue("chat-1");
    vi.spyOn(chat, "get_controls").mockReturnValue({ ...chat.get_controls(), transport: "ready" });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    chat.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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

  const snapshot: AgentSubagentSnapshot = {
    chatId: "chat-1",
    model: { id: "agent", thinkingLevel: "HIGH" },
    context: { tokens: 12_000, compactable: false },
    usage: { input: 8_000, output: 1_500, cacheRead: 2_000, cacheWrite: 0 },
    tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 61.25 },
    entries: [running_prompt, tool_entry],
  };

  /** 让底栏读取独立的子会话，工具图片仍使用主对话的工程作用域。 */
  async function mount_view(store: AgentSubagentSessionStore, retry = vi.fn()) {
    const session: AgentSubagentSession = { id: "42", store, ...store.read_state(), retry };
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <AgentChatStoreContext value={chat}>
              <ViewportHarness session={session} />
            </AgentChatStoreContext>
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
  }

  it("实时速度与工具图片来自当前子会话", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:subagent-tool-image");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    api_blob_mock.mockReset().mockResolvedValue(new Blob(["img"], { type: "image/png" }));
    const store = new AgentSubagentSessionStore();
    store.apply_snapshot(snapshot);
    await mount_view(store);

    await act(async () =>
      store.apply_metrics({
        context: snapshot.context,
        usage: snapshot.usage,
        tokenSpeed: { roundId: running_prompt.id, tokensPerSecond: 84.5 },
      }),
    );
    expect(host.querySelector(".agent-round-footer")?.textContent).toContain("84.5");

    // 只读视口打开工具详情后，图片请求也必须带上子会话身份。
    const tool_button = host.querySelector<HTMLButtonElement>(".agent-process-entry--interactive")!;
    await act(async () => tool_button.click());
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    });
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    await act(async () => tabs[2]!.click());
    await vi.waitFor(() => {
      expect(api_blob_mock).toHaveBeenCalledWith(
        expect.stringContaining("subagentId=42"),
        expect.any(AbortSignal),
      );
    });
  });

  it("首次读取失败可在原位重试", async () => {
    const store = new AgentSubagentSessionStore();
    store.set_load_state("error");
    const retry = vi.fn();
    await mount_view(store, retry);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(retry).toHaveBeenCalledOnce();
  });
});
