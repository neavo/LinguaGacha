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
    const unsub_state = store.subscribe_state(on_state);
    const unsub_speed = store.subscribe_speed(on_speed);

    const snap = make_snapshot();
    store.apply_snapshot(snap);
    expect(on_state).toHaveBeenCalledTimes(1);
    expect(on_speed).toHaveBeenCalledTimes(1);
    expect(store.read_state().load_state).toBe("ready");
    expect(store.read_speed()).toEqual(snap.tokenSpeed);

    // 1. 仅 250ms 实时速度变化时，只通知速度订阅者，绝不触发底栏低频状态重渲染。
    const speed_only: AgentSubagentMetrics = {
      context: { ...snap.context },
      usage: { ...snap.usage },
      tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 88.25 },
    };
    store.apply_metrics(speed_only);
    expect(on_state).toHaveBeenCalledTimes(1);
    expect(on_speed).toHaveBeenCalledTimes(2);

    // 2. 相同指标与速度重复到达时保持静默。
    store.apply_metrics(speed_only);
    expect(on_state).toHaveBeenCalledTimes(1);
    expect(on_speed).toHaveBeenCalledTimes(2);

    // 3. 上下文或累计用量变化才通知低频状态订阅者。
    store.apply_metrics({
      context: { tokens: 16_000, compactable: false },
      usage: { input: 9_000, output: 2_000, cacheRead: 2_500, cacheWrite: 0 },
      tokenSpeed: speed_only.tokenSpeed,
    });
    expect(on_state).toHaveBeenCalledTimes(2);
    expect(on_speed).toHaveBeenCalledTimes(2);

    unsub_state();
    unsub_speed();
  });
});

describe("useAgentSubagentSession", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    push_error_toast.mockReset();
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
  });

  /** 挂载消费 Hook 的探针并持续回传最新会话句柄。 */
  function Probe(props: {
    subagent_id: string | null;
    on_session: (session: AgentSubagentSession | null) => void;
  }): null {
    const session = useAgentSubagentSession(props.subagent_id);
    useEffect(() => {
      props.on_session(session);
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

  async function render_probe(
    store: AgentChatStore,
    subagent_id: string | null,
    on_session: (session: AgentSubagentSession | null) => void,
  ): Promise<void> {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <AgentChatStoreContext.Provider value={store}>
            <Probe subagent_id={subagent_id} on_session={on_session} />
          </AgentChatStoreContext.Provider>
        </LocaleProvider>,
      ),
    );
  }

  it("未选中子代理时零订阅零拉取；激活后缓冲首屏前增量、并发 resync 丢弃慢回包并支持失败重试", async () => {
    const first_load = Promise.withResolvers<AgentSubagentSnapshot>();
    const stale_resync = Promise.withResolvers<AgentSubagentSnapshot>();
    const latest_resync = Promise.withResolvers<AgentSubagentSnapshot>();
    const read_subagent = vi
      .fn<(id: string) => Promise<AgentSubagentSnapshot>>()
      .mockReturnValueOnce(first_load.promise)
      .mockReturnValueOnce(stale_resync.promise)
      .mockReturnValueOnce(latest_resync.promise)
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(make_snapshot({ context: { tokens: 30_000, compactable: false } }));

    const { store, subscribe, emit } = create_store(read_subagent);
    let current: AgentSubagentSession | null = null;
    const on_session = (s: AgentSubagentSession | null) => {
      current = s;
    };

    // 1. subagent_id 为 null 时零订阅、零请求。
    await render_probe(store, null, on_session);
    expect(current).toBeNull();
    expect(subscribe).not.toHaveBeenCalled();
    expect(read_subagent).not.toHaveBeenCalled();

    // 2. 激活后先订阅再拉全量；首屏返回前到达的流式条目与指标应被缓冲并按序重放。
    await render_probe(store, "42", on_session);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(current!.load_state).toBe("loading");

    emit({
      type: "upsert",
      entry: {
        kind: "assistant_message",
        id: "sub:42:assistant:1",
        parts: [{ kind: "text", text: "缓冲中的正文" }],
        status: "running",
        createdAt: 1200,
      },
    });
    emit({
      type: "metrics",
      metrics: {
        context: { tokens: 18_000, compactable: false },
        usage: { input: 9_000, output: 2_000, cacheRead: 2_000, cacheWrite: 0 },
        tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 75 },
      },
    });

    await act(async () => first_load.resolve(make_snapshot()));
    expect(current!.load_state).toBe("ready");
    expect(current!.context.tokens).toBe(18_000);
    expect(current!.store.read_speed()?.tokensPerSecond).toBe(75);
    expect(current!.store.timeline.entry("sub:42:assistant:1")).toBeDefined();

    // 3. 并发两次 resync：较新的响应先返回，滞后的旧响应必须按请求序号丢弃而不覆盖新快照。
    await act(async () => {
      emit({ type: "resync" });
      emit({ type: "resync" });
    });
    expect(read_subagent).toHaveBeenCalledTimes(3);

    await act(async () =>
      latest_resync.resolve(make_snapshot({ context: { tokens: 24_000, compactable: false } })),
    );
    expect(current!.context.tokens).toBe(24_000);

    await act(async () =>
      stale_resync.resolve(make_snapshot({ context: { tokens: 9_999, compactable: false } })),
    );
    expect(current!.context.tokens).toBe(24_000);

    // 4. 切换子代理失败时提示错误 Toast 并进入 error 态，调用 retry() 后可恢复。
    await render_probe(store, "99", on_session);
    await vi.waitFor(() => {
      expect(current!.load_state).toBe("error");
      expect(push_error_toast).toHaveBeenCalledOnce();
    });

    await act(async () => current!.retry());
    await vi.waitFor(() => {
      expect(current!.load_state).toBe("ready");
      expect(current!.context.tokens).toBe(30_000);
    });
  });
});
