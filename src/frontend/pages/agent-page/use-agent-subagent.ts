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

type SubagentLoadState = "loading" | "ready" | "error";

/** 低频指标与加载态切片，仅在模型、上下文、累计用量或加载状态变化时触发底栏重渲染。 */
type SubagentSessionState = Readonly<{
  load_state: SubagentLoadState;
  model: AgentChatModelBinding | null;
  context: AgentContextSnapshot;
  usage: AgentUsageSnapshot;
}>;

/** 同一份子会话供时间线和底栏读取，切换身份后一起释放。 */
export type AgentSubagentSession = SubagentSessionState &
  Readonly<{
    id: string;
    store: AgentSubagentSessionStore;
    retry: () => void;
  }>;

const INITIAL_SESSION_STATE: SubagentSessionState = {
  load_state: "loading",
  model: null,
  context: { tokens: null, compactable: false },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}; // 快照就绪前不展示主对话的用量

const NOOP_SUBSCRIBE = (): (() => void) => () => {}; // 未打开子代理时供 useSyncExternalStore 使用的空订阅
const READ_INITIAL_STATE = (): SubagentSessionState => INITIAL_SESSION_STATE; // 未打开子代理时的稳定空快照读函数

/** 实时速度仅刷新回合数字。模型与用量另行订阅，避免连带重绘输入区和消息正文。 */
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
  public readonly get_token_speed = (): AgentTokenSpeedSnapshot => this.token_speed;

  /** 订阅高频实时速度变化，返回解除订阅句柄。 */
  public readonly subscribe_token_speed = (listener: () => void): (() => void) => {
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

  /** 快照与补拉期间的增量一起写入，时间线订阅者只读取最终条目。 */
  public apply_snapshot(
    snapshot: AgentSubagentSnapshot,
    buffered: readonly SubagentChange[] = [],
  ): void {
    this.timeline.replace(snapshot.entries);
    let metrics: AgentSubagentMetrics = snapshot;
    for (const event of buffered) {
      if (event.type === "subagent_metrics") metrics = event.metrics;
      else this.apply_entries(event);
    }
    this.timeline.notify();
    this.apply_metrics(metrics, snapshot.model);
  }

  /** 高频指标只在上下文、用量或模型实际变化时通知共享底栏。 */
  public apply_metrics(metrics: AgentSubagentMetrics, model = this.state.model): void {
    const { context, usage, tokenSpeed } = metrics;
    const previous = this.state;
    if (
      previous.load_state !== "ready" ||
      previous.model?.id !== model?.id ||
      previous.model?.thinkingLevel !== model?.thinkingLevel ||
      previous.context.tokens !== context.tokens ||
      previous.context.compactable !== context.compactable ||
      previous.usage.input !== usage.input ||
      previous.usage.output !== usage.output ||
      previous.usage.cacheRead !== usage.cacheRead ||
      previous.usage.cacheWrite !== usage.cacheWrite
    ) {
      this.state = { load_state: "ready", model, context, usage };
      this.emit_state();
    }
    this.set_token_speed(tokenSpeed);
  }

  /** 流式更新只通知对应切片。 */
  public apply_stream_event(event: SubagentChange): void {
    if (event.type === "subagent_metrics") {
      this.apply_metrics(event.metrics);
      return;
    }
    this.apply_entries(event);
    this.timeline.notify();
  }

  /** 删除或重排时整体替换，普通增量按条目身份追加或更新。 */
  private apply_entries(event: Exclude<SubagentChange, { type: "subagent_metrics" }>): void {
    if (event.type === "subagent_entries_replace") this.timeline.replace(event.entries);
    else this.timeline.update([event.entry]);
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

type SubagentChange = Exclude<AgentSubagentStreamEvent, { type: "resync" }>;

/** 只订阅当前查看的子会话，重试或切换目标时释放上一轮订阅。 */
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

  useEffect(() => {
    if (subagent_id === null || session_store === null || chat_store === null) return;
    let pending: SubagentChange[] | null = null; // 每次请求独占缓冲区，替换或卸载后迟到的回包自然失效
    let failure_reported = false; // 连续自动补拉失败只提示一次，成功或手动重试后恢复提示

    /** 首屏和补拉都可能收到比快照新的终帧，合并后再公开。补拉失败时保留已显示的内容。 */
    const load_snapshot = async (): Promise<void> => {
      const buffered: SubagentChange[] = [];
      pending = buffered;
      let snapshot: AgentSubagentSnapshot;
      try {
        snapshot = await chat_store.read_subagent(subagent_id);
      } catch (error) {
        if (pending !== buffered) return;
        pending = null;
        if (session_store.read_state().load_state !== "ready")
          session_store.set_load_state("error");
        if (!failure_reported) notify_load_failed(error);
        failure_reported = true;
        return;
      }
      if (pending !== buffered) return;
      pending = null;
      failure_reported = false;
      session_store.apply_snapshot(snapshot, buffered);
    };

    const unsubscribe = chat_store.subscribe_subagent_events(subagent_id, (event) => {
      if (event.type === "resync") {
        void load_snapshot();
        return;
      }
      pending?.push(event);
      // 补拉期间继续显示实时变化，失败时也不会丢失已收到的增量。
      if (session_store.read_state().load_state === "ready")
        session_store.apply_stream_event(event);
    });
    session_store.set_load_state("loading");
    void load_snapshot();
    return () => {
      pending = null;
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
