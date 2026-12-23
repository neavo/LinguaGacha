import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  AgentChatModelBinding,
  AgentContextSnapshot,
  AgentEntry,
  AgentTokenSpeedSnapshot,
  AgentUsageSnapshot,
} from "@shared/agent";
import type { AgentSubagentMetrics, AgentSubagentSnapshot } from "@shared/agent-subagent";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  AgentChatStoreContext,
  type AgentSubagentStreamEvent,
} from "@frontend/app/session/agent/agent-chat-context";
import { AgentTimelineStore } from "@frontend/app/session/agent/agent-timeline-store";

export type SubagentLoadState = "loading" | "ready" | "error"; // 首次按需拉取的三态视图状态

/** 低频指标与加载态切片，仅在模型、上下文、累计用量或加载状态变化时触发底栏重渲染。 */
type SubagentSessionState = Readonly<{
  load_state: SubagentLoadState;
  model: AgentChatModelBinding | null;
  context: AgentContextSnapshot;
  usage: AgentUsageSnapshot;
}>;

/** 页面消费的单只子代理只读会话句柄，聚合低频状态、局部存储与失败重试入口。 */
export type AgentSubagentSession = SubagentSessionState &
  Readonly<{
    id: string;
    store: AgentSubagentSessionStore;
    retry: () => void;
  }>;

const EMPTY_SUBAGENT_CONTEXT: AgentContextSnapshot = Object.freeze({
  tokens: null,
  compactable: false,
}); // 首次快照就绪前的空上下文占位
const EMPTY_SUBAGENT_USAGE: AgentUsageSnapshot = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
}); // 首次快照就绪前的零累计消耗占位
const INITIAL_SESSION_STATE: SubagentSessionState = Object.freeze({
  load_state: "loading",
  model: null,
  context: EMPTY_SUBAGENT_CONTEXT,
  usage: EMPTY_SUBAGENT_USAGE,
}); // 未就绪或未激活时的稳定初始快照

const NOOP_SUBSCRIBE = (): (() => void) => () => {}; // 未打开子代理时供 useSyncExternalStore 使用的空订阅
const READ_INITIAL_STATE = (): SubagentSessionState => INITIAL_SESSION_STATE; // 未打开子代理时的稳定空快照读函数

/**
 * 单只子代理的局部外部存储：将时间线条目、低频指标（模型/上下文/用量）与高频实时速度隔离订阅，
 * 避免 250ms 测速刷新触发共享底栏或消息正文重渲染。
 */
export class AgentSubagentSessionStore {
  public readonly timeline = new AgentTimelineStore(); // 局部只读时间线存储，随子代理卸载释放
  private state: SubagentSessionState = INITIAL_SESSION_STATE; // 当前加载态与低频模型/上下文/用量切片
  private token_speed: AgentTokenSpeedSnapshot = null; // 独立高频实时速度切片，仅由回合底栏数字消费
  private readonly state_listeners = new Set<() => void>(); // 订阅低频状态切片的监听集合
  private readonly speed_listeners = new Set<() => void>(); // 订阅实时速度切片的监听集合

  /** 读取当前低频状态切片（供 `useSyncExternalStore` 消费）。 */
  public readonly read_state = (): SubagentSessionState => this.state;

  /** 订阅低频状态切片变化，返回解除订阅句柄。 */
  public readonly subscribe_state = (listener: () => void): (() => void) => {
    this.state_listeners.add(listener);
    return () => {
      this.state_listeners.delete(listener);
    };
  };

  /** 读取当前实时生成速度切片（供回合底栏独立订阅）。 */
  public readonly read_speed = (): AgentTokenSpeedSnapshot => this.token_speed;

  /** 订阅高频实时速度变化，返回解除订阅句柄。 */
  public readonly subscribe_speed = (listener: () => void): (() => void) => {
    this.speed_listeners.add(listener);
    return () => {
      this.speed_listeners.delete(listener);
    };
  };

  /** 切换加载态（首次拉取或失败重试），保留已有指标避免界面闪空。 */
  public set_load_state(load_state: SubagentLoadState): void {
    if (this.state.load_state === load_state) return;
    this.state = { ...this.state, load_state };
    this.emit_state();
  }

  /** 应用完整按需快照并同步通知各订阅切片。 */
  public apply_snapshot(snapshot: AgentSubagentSnapshot): void {
    this.timeline.replace(snapshot.entries);
    this.timeline.notify();
    const next_state: SubagentSessionState = {
      load_state: "ready",
      model: snapshot.model,
      context: snapshot.context,
      usage: snapshot.usage,
    };
    if (!are_session_states_equal(this.state, next_state)) {
      this.state = next_state;
      this.emit_state();
    }
    this.set_token_speed(snapshot.tokenSpeed);
  }

  /** 应用增量指标：上下文与用量变化通知低频底栏，实时速度变化仅通知回合底栏数字。 */
  public apply_metrics(metrics: AgentSubagentMetrics): void {
    if (
      this.state.context.tokens !== metrics.context.tokens ||
      this.state.context.compactable !== metrics.context.compactable ||
      !are_usages_equal(this.state.usage, metrics.usage)
    ) {
      this.state = {
        ...this.state,
        context: metrics.context,
        usage: metrics.usage,
      };
      this.emit_state();
    }
    this.set_token_speed(metrics.tokenSpeed);
  }

  /** 将流式条目与指标增量写入局部存储。 */
  public apply_stream_event(event: Exclude<AgentSubagentStreamEvent, { type: "resync" }>): void {
    if (event.type === "metrics") {
      this.apply_metrics(event.metrics);
      return;
    }
    if (event.type === "replace") this.timeline.replace(event.entries);
    else this.timeline.update([event.entry]);
    this.timeline.notify();
  }

  /** 按回合与数值去重更新实时速度切片，避免重复广播相同速度。 */
  private set_token_speed(next: AgentTokenSpeedSnapshot): void {
    if (
      next?.roundId === this.token_speed?.roundId &&
      next?.tokensPerSecond === this.token_speed?.tokensPerSecond
    )
      return;
    this.token_speed = next;
    for (const listener of this.speed_listeners) listener();
  }

  /** 通知所有低频状态切片订阅者重新读取快照。 */
  private emit_state(): void {
    for (const listener of this.state_listeners) listener();
  }
}

/** 比较两份累计用量快照是否字段全等。 */
function are_usages_equal(a: AgentUsageSnapshot, b: AgentUsageSnapshot): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite
  );
}

/** 比较两份低频会话切片是否无可见变化，用于保持引用稳定。 */
function are_session_states_equal(a: SubagentSessionState, b: SubagentSessionState): boolean {
  return (
    a.load_state === b.load_state &&
    a.model?.id === b.model?.id &&
    a.model?.thinkingLevel === b.model?.thinkingLevel &&
    a.context.tokens === b.context.tokens &&
    a.context.compactable === b.context.compactable &&
    are_usages_equal(a.usage, b.usage)
  );
}

/** 按条目 ID 细粒度订阅子代理时间线，避免流式输出重绘已定稿条目。 */
export function useSubagentEntry(
  timeline: AgentTimelineStore,
  id: string | null,
): AgentEntry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => timeline.subscribe_entry(id, listener),
    [timeline, id],
  );
  const read = useCallback(() => timeline.entry(id), [timeline, id]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * 按需管理单只子代理的拉取与实时增量订阅；`subagent_id` 为 `null` 时零订阅、零状态分配。
 */
export function useAgentSubagentSession(subagent_id: string | null): AgentSubagentSession | null {
  const { t } = useI18n();
  const chat_store = useContext(AgentChatStoreContext);
  const [reload_seq, set_reload_seq] = useState(0); // 失败重试时递增，重新触发首次全量拉取
  const session_store = useMemo(
    () => (subagent_id === null ? null : new AgentSubagentSessionStore()),
    [subagent_id],
  );

  // 稳定封装失败提示，避免 `t` 引用变化导致时间线重订阅。
  const notify_load_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.load_failed"), error);
  });

  // 先订阅增量再拉全量，并用单调请求序号隔离并发 resync 回包，防止慢响应覆盖新状态。
  useEffect(() => {
    if (subagent_id === null || session_store === null || chat_store === null) return;
    let cancelled = false;
    let initial_loaded = false;
    let load_seq = 0; // 单调递增请求序号，丢弃迟到的旧快照回包
    const buffered: AgentSubagentStreamEvent[] = []; // 首屏快照返回前暂存的流式事件

    /** 拉取全量快照并在首次就绪后按序重放缓冲增量；静默重同步失败保留当前内容。 */
    const load_snapshot = async (silent: boolean): Promise<void> => {
      const request_seq = ++load_seq;
      if (!silent) session_store.set_load_state("loading");
      try {
        const snapshot = await chat_store.read_subagent(subagent_id);
        if (cancelled || request_seq !== load_seq) return;
        session_store.apply_snapshot(snapshot);
        initial_loaded = true;
        if (buffered.length > 0) {
          let needs_resync = false;
          for (const event of buffered.splice(0)) {
            if (event.type === "resync") needs_resync = true;
            else session_store.apply_stream_event(event);
          }
          if (needs_resync) void load_snapshot(true);
        }
      } catch (error) {
        if (cancelled || request_seq !== load_seq) return;
        if (!silent) {
          session_store.set_load_state("error");
          notify_load_failed(error);
        }
      }
    };

    /** 将流式事件分发到重同步或局部存储增量入口。 */
    const handle_stream_event = (event: AgentSubagentStreamEvent): void => {
      if (event.type === "resync") {
        void load_snapshot(true);
        return;
      }
      session_store.apply_stream_event(event);
    };

    const unsubscribe = chat_store.subscribe_subagent_events(subagent_id, (event) => {
      if (!initial_loaded) {
        buffered.push(event);
        return;
      }
      handle_stream_event(event);
    });

    void load_snapshot(false);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [chat_store, reload_seq, session_store, subagent_id]);

  const state = useSyncExternalStore(
    session_store?.subscribe_state ?? NOOP_SUBSCRIBE,
    session_store?.read_state ?? READ_INITIAL_STATE,
    session_store?.read_state ?? READ_INITIAL_STATE,
  );
  const retry = useCallback(() => set_reload_seq((seq) => seq + 1), []);

  if (subagent_id === null || session_store === null) return null;
  return {
    id: subagent_id,
    store: session_store,
    ...state,
    retry,
  };
}
