import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry } from "@shared/agent";
import type { AgentSubagentMetrics, AgentSubagentSnapshot } from "@shared/agent-subagent";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import type {
  AgentChatStore,
  AgentSubagentStreamEvent,
} from "@frontend/app/session/agent/agent-chat-store";
import {
  AgentSubagentSessionStore,
  useAgentSubagentSession,
  type AgentSubagentSession,
} from "./use-agent-subagent";

const push_error_toast = vi.hoisted(() => vi.fn());

vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast,
}));

const base_prompt: AgentEntry = {
  kind: "user_message",
  id: "sub:42:prompt",
  delivery: "round",
  text: "核对术语表",
  createdAt: 1000,
  status: "running",
  endedAt: null,
  averageTokensPerSecond: null,
};

/** 构造带默认指标的子代理按需快照，便于按字段覆写测试场景。 */
function make_snapshot(overrides: Partial<AgentSubagentSnapshot> = {}): AgentSubagentSnapshot {
  return {
    chatId: "chat-1",
    model: { id: "agent", thinkingLevel: "HIGH" },
    context: { tokens: 12_000, compactable: false },
    usage: { input: 8_000, output: 1_500, cacheRead: 2_000, cacheWrite: 0 },
    tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 60 },
    entries: [base_prompt],
    ...overrides,
  };
}

describe("AgentSubagentSessionStore", () => {
  it("将高频实时速度与低频指标拆通道通知，且相同值去重不触发重渲染", () => {
    const store = new AgentSubagentSessionStore();
    const on_state = vi.fn();
    const on_speed = vi.fn();
    const snap = make_snapshot();
    store.apply_snapshot(snap);
    store.subscribe_state(on_state);
    store.subscribe_token_speed(on_speed);

    const speed_only: AgentSubagentMetrics = {
      context: { ...snap.context },
      usage: { ...snap.usage },
      tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 88.25 },
    };
    store.apply_metrics(speed_only);
    store.apply_metrics(speed_only);
    expect(on_state).not.toHaveBeenCalled();
    expect(on_speed).toHaveBeenCalledOnce();

    store.apply_metrics({
      context: { tokens: 16_000, compactable: false },
      usage: { input: 9_000, output: 2_000, cacheRead: 2_500, cacheWrite: 0 },
      tokenSpeed: speed_only.tokenSpeed,
    });
    expect(on_state).toHaveBeenCalledOnce();
    expect(on_speed).toHaveBeenCalledOnce();
  });
});

describe("useAgentSubagentSession", () => {
  let root: Root;
  let current: AgentSubagentSession | null;

  beforeEach(() => {
    root = createRoot(document.createElement("div"));
    push_error_toast.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  /** 仅记录 React 已提交的会话状态。 */
  function Probe({ id }: { id: string | null }): null {
    const session = useAgentSubagentSession(id);
    useEffect(() => {
      current = session;
    });
    return null;
  }

  /** 构造可控的最小 `AgentChatStore` 替身，供验证订阅、缓冲与并发重同步。 */
  function create_store(read_subagent: (id: string) => Promise<AgentSubagentSnapshot>) {
    const listeners = new Set<(event: AgentSubagentStreamEvent) => void>();
    const subscribe = vi.fn((_id: string, listener: (e: AgentSubagentStreamEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    const store = {
      read_subagent,
      subscribe_subagent_events: subscribe,
    } as unknown as AgentChatStore;
    const emit = (event: AgentSubagentStreamEvent) => {
      for (const listener of listeners) listener(event);
    };
    return { store, subscribe, emit };
  }

  /** 切换查看目标时复用对话页实例。 */
  async function render_probe(store: AgentChatStore, id: string | null): Promise<void> {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <AgentChatStoreContext value={store}>
            <Probe id={id} />
          </AgentChatStoreContext>
        </LocaleProvider>,
      ),
    );
  }

  it("首次拉取和补拉都保留期间到达的增量，并发补拉只接收最新响应", async () => {
    const first_load = Promise.withResolvers<AgentSubagentSnapshot>();
    const stale_resync = Promise.withResolvers<AgentSubagentSnapshot>();
    const latest_resync = Promise.withResolvers<AgentSubagentSnapshot>();
    const read_subagent = vi
      .fn<(id: string) => Promise<AgentSubagentSnapshot>>()
      .mockReturnValueOnce(first_load.promise)
      .mockReturnValueOnce(stale_resync.promise)
      .mockReturnValueOnce(latest_resync.promise);

    const { store, subscribe, emit } = create_store(read_subagent);
    await render_probe(store, null);
    expect(current).toBeNull();
    expect(subscribe).not.toHaveBeenCalled();
    expect(read_subagent).not.toHaveBeenCalled();

    // 首屏就绪前收到的条目与指标必须在快照之后生效。
    await render_probe(store, "42");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(current!.load_state).toBe("loading");

    emit({
      type: "subagent_entry_upsert",
      subagentId: "42",
      entry: {
        kind: "assistant_message",
        id: "sub:42:assistant:1",
        parts: [{ kind: "text", text: "缓冲中的正文" }],
        status: "running",
        createdAt: 1200,
      },
    });
    emit({
      type: "subagent_metrics",
      subagentId: "42",
      metrics: {
        context: { tokens: 18_000, compactable: false },
        usage: { input: 9_000, output: 2_000, cacheRead: 2_000, cacheWrite: 0 },
        tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 75 },
      },
    });

    await act(async () => first_load.resolve(make_snapshot()));
    expect(current!.load_state).toBe("ready");
    expect(current!.context.tokens).toBe(18_000);
    expect(current!.store.get_token_speed()?.tokensPerSecond).toBe(75);
    expect(current!.store.timeline.entry("sub:42:assistant:1")).toBeDefined();

    // 连续两次补拉，新请求先返回。
    await act(async () => {
      emit({ type: "resync" });
      emit({ type: "resync" });
    });
    expect(read_subagent).toHaveBeenCalledTimes(3);

    // 补拉期间到达的终帧不能被稍后返回的快照抹掉。
    const finished = { ...base_prompt, status: "success" as const, endedAt: 2_000 };
    await act(async () =>
      emit({ type: "subagent_entry_upsert", subagentId: "42", entry: finished }),
    );
    await act(async () =>
      latest_resync.resolve(make_snapshot({ context: { tokens: 24_000, compactable: false } })),
    );
    expect(current!.store.timeline.entry(base_prompt.id)?.status).toBe("success");
    expect(current!.context.tokens).toBe(24_000);

    await act(async () =>
      stale_resync.resolve(make_snapshot({ context: { tokens: 9_999, compactable: false } })),
    );
    expect(current!.context.tokens).toBe(24_000);
  });

  it("连续补拉失败只提示一次，重试成功后保留已有内容并恢复提示", async () => {
    const read = vi.fn().mockRejectedValue(new Error("network down"));
    const { store, emit } = create_store(read);
    const resync = () => act(async () => emit({ type: "resync" }));
    await render_probe(store, "42");
    expect(current!.load_state).toBe("error");
    await resync();
    expect(push_error_toast).toHaveBeenCalledOnce();
    read.mockResolvedValueOnce(make_snapshot());
    await act(async () => current!.retry());
    await resync();
    await resync();
    expect(current!.load_state).toBe("ready");
    expect(current!.store.timeline.entry(base_prompt.id)).toEqual(base_prompt);
    expect(push_error_toast).toHaveBeenCalledTimes(2);
  });
});
