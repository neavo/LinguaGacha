import { AgentTimelineStore } from "./agent-timeline-store";
export type { AgentTimelineSlice } from "./agent-timeline-store";
import { AppError } from "@shared/error";
import { AgentInputDraft } from "./agent-input-draft";
import type { ModelSelectionInput } from "@shared/model-selection";
import { AGENT_CHAT_EVENT_TOPIC, normalize_agent_message_input } from "@shared/agent";
import type {
  AgentCommandAck,
  AgentInputCommandKind,
  AgentInputCommandAck,
  AgentContextSnapshot,
  AgentInputQueueSnapshot,
  AgentMessageInput,
  AgentPendingQuestion,
  AgentQuestionResponse,
  AgentChatEvent,
  AgentChatChange,
  AgentChatModelBinding,
  AgentChatSnapshot,
  AgentChatStatus,
  AgentSkillSnapshot,
  AgentTokenSpeedSnapshot,
  AgentRunOutputSnapshot,
  AgentCompletedRoundSnapshot,
  AgentUsageSnapshot,
  AgentEntry,
} from "@shared/agent";
import type {
  AgentSubagentMetrics,
  AgentSubagentSnapshot,
  AgentSubagentSummary,
} from "@shared/agent-subagent";

import { is_json_record, type JsonRecord } from "@domain/json";
import { createAgentApi } from "@frontend/app/desktop/scoped-api";
import { subscribe_desktop_events } from "@frontend/app/desktop/desktop-events";
import {
  read_agent_input_history,
  replace_agent_input_history,
  update_agent_input_history,
} from "./agent-input-history";
import {
  AgentQuestionCountdown,
  type AgentQuestionCountdownSnapshot,
  AGENT_QUESTION_DEFAULT_OPTION_INDEX,
} from "./agent-question-countdown";

export type AgentCommand =
  | "send"
  | "fork"
  | "revise"
  | "continue"
  | "reset"
  | "compact"
  | "stop"
  | "queue_update"
  | "queue_delete"
  | "queue_reorder"
  | "queue_send"
  | "question"
  | null;

export type AgentTransportState = "restoring" | "ready" | "restore_failed" | "disconnected";

export type AgentControlsSlice = Readonly<{
  state: AgentChatStatus;
  model: AgentChatModelBinding | null; // 已有对话独立持有的主控模型与思考等级；null 表示跟随全局默认
  doing: string | null; // 模型维护的任务阶段
  pendingQuestion: AgentPendingQuestion | null;
  completedRound: AgentCompletedRoundSnapshot | null;
  context: AgentContextSnapshot;
  usage: AgentUsageSnapshot;
  transport: AgentTransportState;
  command: AgentCommand;
}>;

export type AgentQueueSlice = Readonly<{ inputQueue: AgentInputQueueSnapshot }>;
export type AgentSkillsSlice = Readonly<{ skills: readonly AgentSkillSnapshot[] }>;

export type AgentInputState = {
  revision: number;
  draft: AgentInputDraft;
  read_history: () => readonly string[];
  replace_history: (previous_text: string, next_text: string) => void;
};

export type AgentChatActions = Readonly<{
  send: (message: AgentMessageInput) => Promise<void>;
  forkRound: (roundId: string) => Promise<void>;
  reviseRound: (entryId: string, message: AgentMessageInput) => Promise<void>;
  updateQueuedMessage: (id: string, message: AgentMessageInput) => Promise<void>;
  deleteQueuedMessage: (id: string) => Promise<void>;
  reorderQueuedMessages: (ids: readonly string[]) => Promise<void>;
  sendQueuedMessage: (id: string) => Promise<void>;
  continue: (message?: AgentMessageInput) => Promise<void>;
  compactContext: () => Promise<void>;
  selectModel: (input: ModelSelectionInput) => Promise<void>;
  reset: () => Promise<void>;
  stop: () => Promise<void>;
  resolveQuestion: (id: string, response: AgentQuestionResponse) => Promise<void>;
  setQuestionFocused: (id: string, focused: boolean) => void;
  reconnect: () => void;
}>;

const PENDING_INPUT_KEY = "agent.pending_input_command";
type PendingInputCommand = {
  chatId: string;
  commandId: string;
  kind: AgentInputCommandKind;
  request: JsonRecord;
  message: AgentMessageInput | null;
};

export type AgentSubagentStreamEvent =
  | { type: "upsert"; entry: AgentEntry }
  | { type: "replace"; entries: AgentEntry[] }
  | { type: "metrics"; metrics: AgentSubagentMetrics }
  | { type: "resync" };

type StoreSlice =
  | "speed"
  | "run_output"
  | "subagents"
  | "controls"
  | "queue"
  | "skills"
  | "input"
  | "countdown";
type Listener = () => void;
type SubagentEventListener = (event: AgentSubagentStreamEvent) => void;

const EMPTY_RUN_OUTPUTS: AgentRunOutputSnapshot = Object.freeze({});
const EMPTY_SUBAGENTS: readonly AgentSubagentSummary[] = Object.freeze([]);

const EMPTY_CONTROLS: AgentControlsSlice = {
  state: "idle",
  model: null,
  doing: null,
  pendingQuestion: null,
  completedRound: null,
  context: { tokens: null, compactable: false },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  transport: "restoring",
  command: null,
};
const EMPTY_QUEUE: AgentQueueSlice = {
  inputQueue: { paused: false, canSendNow: false, items: [] },
};
const EMPTY_SKILLS: AgentSkillsSlice = { skills: [] };

/** renderer 侧唯一 Agent 会话镜像。后端事实经 `revision` 校验进入切片，提问倒计时独立发布。 */
export class AgentChatStore {
  private chat_id: string | null = null;
  private token_speed: AgentTokenSpeedSnapshot = null;
  private run_output: AgentRunOutputSnapshot = EMPTY_RUN_OUTPUTS;
  private subagents: readonly AgentSubagentSummary[] = EMPTY_SUBAGENTS;
  public readonly timeline = new AgentTimelineStore();
  private batching = false; // 快照与增量批次共用的跨切片通知屏障
  private readonly pendingSlices = new Set<StoreSlice>(); // 每个切片在批次结束时只通知一次
  private readonly subagentListeners = new Map<string, Set<SubagentEventListener>>(); // 仅打开中的只读子代理视图订阅实时流
  private readonly pendingSubagentEvents = new Map<string, AgentSubagentStreamEvent[]>(); // 批次结束时统一投递，避免渲染期读到半批状态
  private controls = EMPTY_CONTROLS;
  private queue = EMPTY_QUEUE;
  private skills = EMPTY_SKILLS;
  private input: AgentInputState;
  private revision = 0;
  private loaded_once = false;
  private connection_generation = 0; // 每次连接或断开都推进，隔离迟到的 SSE / `snapshot` 异步结果
  private unsubscribe_events: (() => void) | undefined;
  private restoring_generation: number | null = null; // 同一连接世代只允许一个 `snapshot` 恢复请求
  private pending_events: AgentChatEvent[] = []; // `snapshot` 期间暂存，成功后按 `revision` 重放
  private readonly draft: AgentInputDraft;
  public readonly api: ReturnType<typeof createAgentApi>;
  public readonly projectId: string | undefined;
  private input_history: string[];
  private pending_input: PendingInputCommand | null = null;
  private selecting_model = false; // 独立于输入命令槽，允许运行中切换下一轮模型
  private readonly listeners: Record<StoreSlice, Set<Listener>> = {
    speed: new Set(),
    run_output: new Set(),
    subagents: new Set(),
    controls: new Set(),
    queue: new Set(),
    skills: new Set(),
    input: new Set(),
    countdown: new Set(),
  };
  private readonly countdown: AgentQuestionCountdown;
  private readonly on_error: (error: unknown, context: "question" | "restore") => void;
  private readonly storage: Storage;

  public readonly actions: AgentChatActions;

  /** 建立稳定的命令入口与草稿会话，连接由生命周期入口启动。 */
  public constructor(
    storage: Storage,
    on_error: (error: unknown, context: "question" | "restore") => void,
    projectId?: string,
  ) {
    this.storage = storage;
    this.projectId = projectId;
    this.api = createAgentApi(projectId);
    this.draft = new AgentInputDraft(this.api.upload);
    this.on_error = on_error;
    this.countdown = new AgentQuestionCountdown(
      () => this.emit("countdown"),
      (pending) => {
        // 到期回调绑定原问题，复用手动提交的命令槽和错误反馈。
        void this.resolve_question(pending.id, {
          kind: "option",
          optionId: pending.question.options[AGENT_QUESTION_DEFAULT_OPTION_INDEX].id,
        });
      },
    );
    this.input_history = read_agent_input_history(storage);
    this.input = this.create_input_state(0);
    this.actions = {
      send: this.send,
      forkRound: this.fork_round,
      reviseRound: this.revise_round,
      updateQueuedMessage: this.update_queued_message,
      deleteQueuedMessage: this.delete_queued_message,
      reorderQueuedMessages: this.reorder_queued_messages,
      sendQueuedMessage: this.send_queued_message,
      continue: this.continue_chat,
      compactContext: this.compact_context,
      selectModel: this.select_model,
      reset: () => this.reset(),
      stop: this.stop,
      resolveQuestion: this.resolve_question,
      setQuestionFocused: (id, focused) => this.countdown.set_focused(id, focused),
      reconnect: this.reconnect,
    };
  }

  /** 返回稳定的速度切片，供当前回合状态条独立订阅。 */
  public readonly get_token_speed = (): AgentTokenSpeedSnapshot => this.token_speed;
  /** 速度变化只通知对应订阅者。 */
  public readonly subscribe_token_speed = (listener: Listener): (() => void) =>
    this.subscribe("speed", listener);
  /** 返回运行中工具的日志末尾映射，供对应工具行与详情独立订阅。 */
  public readonly get_run_output = (): AgentRunOutputSnapshot => this.run_output;
  /** 日志末尾变化只通知运行输出订阅者。 */
  public readonly subscribe_run_output = (listener: Listener): (() => void) =>
    this.subscribe("run_output", listener);
  /** 返回当前活动分支最新批次的子代理摘要列表（0–4 只）。 */
  public readonly get_subagents = (): readonly AgentSubagentSummary[] => this.subagents;
  /** 子代理批次与状态变化只通知工作区侧栏和对应工具块。 */
  public readonly subscribe_subagents = (listener: Listener): (() => void) =>
    this.subscribe("subagents", listener);

  /** 按需拉取任意活跃或历史子代理的完整只读时间线快照。 */
  public async read_subagent(id: string): Promise<AgentSubagentSnapshot> {
    const chatId = this.chat_id;
    if (chatId === null) throw new AppError("runtime.cancelled");
    const query = new URLSearchParams({ chatId, id });
    return this.api.get<AgentSubagentSnapshot>(`/api/agent/subagent?${query}`);
  }

  /** 订阅单只子代理的实时时间线增量与重同步通知，关闭视图时自动回收。 */
  public subscribe_subagent_events(
    subagentId: string,
    listener: SubagentEventListener,
  ): () => void {
    let set = this.subagentListeners.get(subagentId);
    if (set === undefined) {
      set = new Set();
      this.subagentListeners.set(subagentId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.subagentListeners.delete(subagentId);
    };
  }

  /** 返回时间线缓存，供独立消息区订阅。 */
  public readonly get_timeline = this.timeline.read;
  /** 返回后端控制事实与前端命令占用。 */
  public readonly get_controls = (): AgentControlsSlice => this.controls;
  /** 返回后端拥有的输入队列快照。 */
  public readonly get_queue = (): AgentQueueSlice => this.queue;
  /** 返回当前可用技能集合。 */
  public readonly get_skills = (): AgentSkillsSlice => this.skills;
  /** 返回当前对话身份，用于隔离异步文件查询。 */
  public readonly get_chat_id = (): string | null => this.chat_id;
  /** 返回跨路由稳定的草稿与历史入口。 */
  public readonly get_input = (): AgentInputState => this.input;
  /** 返回前端时钟缓存，隔离每秒更新。 */
  public readonly get_countdown = (): AgentQuestionCountdownSnapshot => this.countdown.read();
  /** 只通知订阅提问倒计时的组件。 */
  public readonly subscribe_countdown = (listener: Listener): (() => void) =>
    this.subscribe("countdown", listener);

  /** 只通知时间线结构和操作状态，正文由条目订阅者消费。 */
  public readonly subscribe_timeline = (listener: Listener): (() => void) =>
    this.timeline.subscribe(listener);
  /** 只通知运行、连接和命令控制变化。 */
  public readonly subscribe_controls = (listener: Listener): (() => void) =>
    this.subscribe("controls", listener);
  /** 只通知队列顺序与能力变化。 */
  public readonly subscribe_queue = (listener: Listener): (() => void) =>
    this.subscribe("queue", listener);
  /** 只通知技能集合变化。 */
  public readonly subscribe_skills = (listener: Listener): (() => void) =>
    this.subscribe("skills", listener);
  /** 只通知输入会话版本变化。 */
  public readonly subscribe_input = (listener: Listener): (() => void) =>
    this.subscribe("input", listener);

  /** 回执可先提供对话内容，连接建立后再核对修订并处理待确认命令。 */
  public connect(seed?: AgentChatSnapshot): void {
    const generation = ++this.connection_generation;
    this.unsubscribe_events?.();
    this.unsubscribe_events = undefined;
    this.restoring_generation = null;
    this.pending_events = [];
    if (seed) this.apply_snapshot(seed);
    this.loaded_once ||= seed !== undefined && this.pending_input === null;
    this.set_controls({ transport: seed && this.pending_input === null ? "ready" : "restoring" });
    void this.connect_event_stream(generation, seed?.revision);
  }

  /** effect cleanup 只断开当前连接，Store 可被 StrictMode 的下一次 effect 重新连接。 */
  public disconnect(): void {
    this.connection_generation += 1;
    this.restoring_generation = null;
    this.pending_events = [];
    this.unsubscribe_events?.();
    this.unsubscribe_events = undefined;
    this.sync_countdown();
  }

  /** 工程关闭后释放订阅和未完成的上传。 */
  public dispose(): void {
    this.disconnect();
    this.draft.cancel_uploads();
    this.set_controls({ transport: "disconnected" });
  }

  /** 重置可用性同时取决于会话事实和本地草稿。 */
  public readonly subscribe_reset = (listener: Listener): (() => void) => {
    const unsubscribe = [
      this.subscribe_controls(listener),
      this.subscribe_timeline(listener),
      this.subscribe_queue(listener),
      this.draft.subscribe(listener),
    ];
    return () => unsubscribe.forEach((dispose) => dispose());
  };

  /** 草稿和待发队列也是重置可清理的内容。 */
  public readonly can_reset = (): boolean => {
    return (
      this.controls.transport === "ready" &&
      this.controls.state === "idle" &&
      this.controls.command === null &&
      (this.get_timeline().entryIds.length > 0 ||
        this.queue.inputQueue.items.length > 0 ||
        !this.draft.is_empty())
    );
  };

  /** 重置完成通过权威快照切换身份，回执优先应用附带的 `snapshot_seed`。 */
  public async reset(): Promise<void> {
    await this.execute_command("reset", () => this.api.post<AgentCommandAck>("/api/agent/reset"));
  }

  /** 连接世代阻止断开或重连前的迟到响应覆盖当前会话。 */
  private is_current(generation: number): boolean {
    return generation === this.connection_generation;
  }

  /** 先订阅共享事件流再读快照，避免恢复窗口丢失增量。 */
  private async connect_event_stream(generation: number, seed_revision?: number): Promise<void> {
    try {
      let opened_once = false;
      this.unsubscribe_events = subscribe_desktop_events({
        projectId: this.projectId,
        events: {
          [AGENT_CHAT_EVENT_TOPIC]: (payload) => this.receive_event(payload, generation),
        },
        onMalformed: () => this.recover_event_stream(generation),
        onOpen: () => {
          if (!this.is_current(generation)) return;
          if (
            opened_once ||
            seed_revision !== undefined ||
            this.controls.transport === "disconnected" ||
            this.controls.transport === "restore_failed"
          ) {
            // 回执与订阅之间可能只漏最后一条事件，此时不会有后续帧暴露缺口。
            void this.restore_snapshot(generation, opened_once ? undefined : seed_revision);
          }
          opened_once = true;
        },
        onError: () => {
          if (this.is_current(generation)) this.set_transport_failure();
        },
      });
      if (seed_revision === undefined) await this.restore_snapshot(generation);
    } catch (error) {
      if (this.is_current(generation)) {
        this.on_error(error, "restore");
        this.set_transport_failure();
      }
    }
  }

  /** 按消费切片订阅，并返回同一监听器的清理入口。 */
  private subscribe(slice: StoreSlice, listener: Listener): () => void {
    this.listeners[slice].add(listener);
    return () => this.listeners[slice].delete(listener);
  }

  /** 只通知受影响的切片订阅者。 */
  private emit(slice: StoreSlice): void {
    if (this.batching) {
      this.pendingSlices.add(slice);
      return;
    }
    for (const listener of this.listeners[slice]) listener();
  }

  /** 控制事实发生变化时才发布新切片，保留无变化引用。 */
  private set_controls(patch: Partial<AgentControlsSlice>): void {
    const next = { ...this.controls, ...patch };
    if (
      next.state === this.controls.state &&
      next.model?.id === this.controls.model?.id &&
      next.model?.thinkingLevel === this.controls.model?.thinkingLevel &&
      next.doing === this.controls.doing &&
      next.pendingQuestion === this.controls.pendingQuestion &&
      next.completedRound?.roundId === this.controls.completedRound?.roundId &&
      next.completedRound?.exported === this.controls.completedRound?.exported &&
      next.context.tokens === this.controls.context.tokens &&
      next.context.compactable === this.controls.context.compactable &&
      next.usage.input === this.controls.usage.input &&
      next.usage.output === this.controls.usage.output &&
      next.usage.cacheRead === this.controls.usage.cacheRead &&
      next.usage.cacheWrite === this.controls.usage.cacheWrite &&
      next.transport === this.controls.transport &&
      next.command === this.controls.command
    ) {
      return;
    }
    this.controls = next;
    this.sync_countdown();
    this.emit("controls");
  }

  /** 后端提问与连接、命令状态在此汇合，逐秒展示只通知 countdown 消费者。 */
  private sync_countdown(): void {
    this.countdown.sync(
      this.controls.pendingQuestion,
      this.unsubscribe_events !== undefined &&
        this.restoring_generation === null &&
        this.controls.transport === "ready" &&
        this.controls.command === null,
    );
  }

  /** 按修订实时接收事件，只在快照恢复期间暂存。 */
  private receive_event(payload: unknown, generation: number): void {
    if (!this.is_current(generation)) return;
    if (!is_agent_event(payload)) {
      this.recover_event_stream(generation);
      return;
    }
    try {
      if (this.restoring_generation === generation) {
        this.pending_events.push(payload);
      } else if (!this.apply_event(payload)) {
        this.pending_events.push(payload);
        void this.restore_snapshot(generation);
      }
    } catch {
      this.recover_event_stream(generation);
    }
  }

  /** 损坏帧或应用失败时，从当前连接世代重新读取完整快照。 */
  private recover_event_stream(generation: number): void {
    if (!this.is_current(generation)) return;
    this.set_transport_failure();
    void this.restore_snapshot(generation);
  }

  /** 首次恢复失败与已连接后的断线具有不同的页面恢复语义。 */
  private readonly set_transport_failure = (): void => {
    this.set_controls({ transport: this.loaded_once ? "disconnected" : "restore_failed" });
  };

  /** 完整 `snapshot` 在 SSE 监听就绪后读取。全量恢复暂存事件并按修订重放，带 `known_revision` 的轻量追平不阻塞实时事件。 */
  private async restore_snapshot(generation: number, known_revision?: number): Promise<void> {
    if (!this.is_current(generation)) return;
    const blocking = known_revision === undefined; // 不带 known_revision 时全量恢复并暂存期间事件
    if (this.restoring_generation === generation) return;
    if (blocking) {
      this.restoring_generation = generation;
      this.sync_countdown();
    }
    try {
      try {
        const route = "/api/agent/snapshot";
        const snapshot = await this.api.get<AgentChatSnapshot | null>(
          known_revision === undefined ? route : route + "?revision=" + String(known_revision),
        );
        if (!this.is_current(generation)) return;
        // 非阻塞追平期间若已进入全量恢复，让位给后者的完整快照。
        if (!blocking && this.restoring_generation === generation) return;
        if (snapshot !== null && (blocking || snapshot.revision > this.revision)) {
          this.apply_snapshot(snapshot);
        }
        // 同一 SSE 连接按发送顺序交付，修订缺口仍由投影检查。
        if (blocking && !this.apply_events(this.pending_events.splice(0))) {
          throw new TypeError("Agent chat event revision gap remains after snapshot recovery.");
        }
      } finally {
        // 快照已接回事件流，命令状态核对期间仍可应用新事件。
        if (blocking && this.restoring_generation === generation) this.restoring_generation = null;
      }
      await this.reconcile_input();
      if (!this.is_current(generation)) return;
      if (!blocking && this.restoring_generation === generation) return;
      this.loaded_once = true;
      this.set_controls({ transport: "ready" });
    } catch (error) {
      if (this.is_current(generation) && (blocking || this.restoring_generation !== generation)) {
        this.on_error(error, "restore");
        this.set_transport_failure();
      }
    } finally {
      this.sync_countdown();
    }
  }

  /** 旧快照不得覆盖已确认的新投影。合法恢复一次性替换完整业务切片。 */
  private apply_snapshot(snapshot: AgentChatSnapshot): void {
    if (snapshot.revision < this.revision) return;
    this.batching = true;
    try {
      if (this.chat_id !== null && snapshot.chatId !== this.chat_id) {
        this.storage.removeItem(pending_input_key(this.chat_id));
        this.draft.clear();
        this.input = this.create_input_state(this.input.revision + 1);
        this.emit("input");
      }
      if (this.chat_id !== snapshot.chatId) {
        this.pending_input = read_pending_input(this.storage, snapshot.chatId);
        this.chat_id = snapshot.chatId;
      }
      this.revision = snapshot.revision;
      this.set_token_speed(snapshot.tokenSpeed);
      this.set_run_output(snapshot.runOutput ?? EMPTY_RUN_OUTPUTS);
      this.set_subagents(snapshot.subagents ?? EMPTY_SUBAGENTS);
      this.timeline.replace(snapshot.entries);
      // 完整快照替换可能跨过若干子代理增量，通知已打开的子代理视图按需补拉。
      for (const subagentId of this.subagentListeners.keys()) {
        this.queue_subagent_event(subagentId, { type: "resync" });
      }
      this.queue = { inputQueue: snapshot.inputQueue };
      this.skills = { skills: snapshot.skills };
      this.controls = {
        ...this.controls,
        state: snapshot.state,
        model: snapshot.model,
        doing: snapshot.doing,
        pendingQuestion: snapshot.pendingQuestion,
        completedRound: snapshot.completedRound,
        context: snapshot.context,
        usage: snapshot.usage,
      };
      this.sync_countdown();
      this.emit("queue");
      this.emit("skills");
      this.emit("controls");
    } finally {
      this.batching = false;
    }
    this.notify_changes();
  }

  /** 快照恢复与增量事件按回合身份和数值去重，保留切片引用稳定性。 */
  private set_token_speed(speed: AgentTokenSpeedSnapshot): void {
    if (
      speed?.roundId === this.token_speed?.roundId &&
      speed?.tokensPerSecond === this.token_speed?.tokensPerSecond
    )
      return;
    this.token_speed = speed;
    this.emit("speed");
  }

  /** 内容相同时保留原引用，避免运行输出订阅者无效重渲染。 */
  private set_run_output(output: AgentRunOutputSnapshot): void {
    const current = this.run_output;
    if (current === output) return;
    const keys = Object.keys(output);
    const currentKeys = Object.keys(current);
    if (
      keys.length === currentKeys.length &&
      keys.every((key) => {
        const a = output[key];
        const b = current[key];
        return (
          a !== undefined &&
          b !== undefined &&
          a.entryId === b.entryId &&
          a.stdout === b.stdout &&
          a.stderr === b.stderr &&
          a.line === b.line
        );
      })
    )
      return;
    this.run_output = keys.length === 0 ? EMPTY_RUN_OUTPUTS : output;
    this.emit("run_output");
  }

  /** 子代理批次摘要相同时保留原引用，减少侧栏和主时间线工具块重绘。 */
  private set_subagents(next: readonly AgentSubagentSummary[]): void {
    const current = this.subagents;
    if (
      current.length === next.length &&
      current.every((item, index) => {
        const candidate = next[index];
        return (
          candidate !== undefined &&
          item.id === candidate.id &&
          item.persona === candidate.persona &&
          item.status === candidate.status &&
          item.createdAt === candidate.createdAt &&
          item.endedAt === candidate.endedAt &&
          item.activity === candidate.activity
        );
      })
    )
      return;
    this.subagents = next.length === 0 ? EMPTY_SUBAGENTS : next;
    this.emit("subagents");
  }

  /** 将单个子代理的实时条目增量暂存入队，待当前事件批次应用完毕后统一派发。 */
  private queue_subagent_event(subagentId: string, event: AgentSubagentStreamEvent): void {
    if (!this.subagentListeners.has(subagentId)) return;
    let queue = this.pendingSubagentEvents.get(subagentId);
    if (queue === undefined) {
      queue = [];
      this.pendingSubagentEvents.set(subagentId, queue);
    }
    queue.push(event);
  }

  /** 顺序重放事件，遇到首个修订缺口交由快照恢复。 */
  private apply_events(events: readonly AgentChatEvent[]): boolean {
    for (const event of events) {
      if (!this.apply_event(event)) return false;
    }
    return true;
  }

  /** 返回 false 表示发现 `revision` 缺口，调用方必须转入完整快照恢复。 */
  private apply_event(event: AgentChatEvent): boolean {
    if (event.revision <= this.revision) return true;
    if (event.revision !== this.revision + 1) return false;
    if (event.type === "snapshot_seed") {
      this.apply_snapshot(event.snapshot);
      return true;
    }

    this.revision = event.revision;
    this.batching = true;
    try {
      for (const change of event.changes) this.apply_change(change);
    } finally {
      this.batching = false;
    }
    this.notify_changes();
    return true;
  }

  /** 快照与增量批次都在事实完整写入后通知，订阅回调可读取其他切片。 */
  private notify_changes(): void {
    this.timeline.notify();
    const slices = [...this.pendingSlices];
    this.pendingSlices.clear();
    for (const slice of slices) this.emit(slice);
    if (this.pendingSubagentEvents.size > 0) {
      const batch = [...this.pendingSubagentEvents.entries()];
      this.pendingSubagentEvents.clear();
      for (const [subagentId, events] of batch) {
        const listeners = this.subagentListeners.get(subagentId);
        if (listeners === undefined) continue;
        for (const event of events) {
          for (const listener of listeners) listener(event);
        }
      }
    }
  }

  /** 写入已校验的单项事实，订阅通知统一在批次结束后发出。 */
  private apply_change(change: AgentChatChange): void {
    switch (change.type) {
      case "skills_changed":
        this.skills = { skills: change.skills };
        this.emit("skills");
        break;
      case "token_speed":
        this.set_token_speed(change.tokenSpeed);
        break;
      case "run_output":
        this.set_run_output(change.runOutput);
        break;
      case "subagents":
        this.set_subagents(change.subagents);
        break;
      case "subagent_entry_upsert":
        this.queue_subagent_event(change.subagentId, { type: "upsert", entry: change.entry });
        break;
      case "subagent_entries_replace":
        this.queue_subagent_event(change.subagentId, {
          type: "replace",
          entries: change.entries,
        });
        break;
      case "subagent_metrics":
        this.queue_subagent_event(change.subagentId, {
          type: "metrics",
          metrics: change.metrics,
        });
        break;
      case "completed_round":
        this.set_controls({ completedRound: change.completedRound });
        break;
      case "chat_status":
        this.set_controls({ state: change.state });
        break;
      case "model":
        this.set_controls({ model: change.model });
        break;
      case "pending_question":
        this.set_controls({ pendingQuestion: change.pendingQuestion });
        break;
      case "context":
        this.set_controls({ context: change.context });
        break;
      case "usage":
        this.set_controls({ usage: change.usage });
        break;
      case "input_queue":
        this.queue = { inputQueue: change.inputQueue };
        this.emit("queue");
        break;
      case "doing":
        this.set_controls({ doing: change.doing });
        break;
      case "entry_upsert":
        this.timeline.update([change.entry]);
        break;
    }
  }

  /** 校验回执修订并优先应用附带的同步事件，与 SSE 按单调修订幂等去重，仍有缺口时补读快照。 */
  private async reconcile_ack(ack: AgentCommandAck, generation: number): Promise<void> {
    assert_ack_revision(ack);
    if (ack.events !== undefined) {
      if (!Array.isArray(ack.events) || !ack.events.every(is_agent_event)) {
        throw new TypeError("Invalid agent command acknowledgement.");
      }
      this.apply_events(ack.events);
    }
    if (ack.revision > this.revision) await this.restore_snapshot(generation);
  }

  /** 命令槽只负责串行提交，回执优先应用附带事件，仍有修订缺口时补读快照。 */
  private async execute_command(
    command: Exclude<AgentCommand, null>,
    request: () => Promise<AgentCommandAck | undefined>,
  ): Promise<void> {
    if (this.controls.command !== null) return;
    this.set_controls({ command });
    try {
      const result = await request();
      if (result === undefined) return;
      await this.reconcile_ack(result, this.connection_generation);
    } finally {
      this.set_controls({ command: null });
    }
  }

  /** 命令绑定发起时的对话，先保存参数，未知结果的重试复用原身份。 */
  private async submit_input(
    kind: AgentInputCommandKind,
    path: string,
    request: JsonRecord,
    message: AgentMessageInput | null = null,
  ): Promise<AgentCommandAck> {
    const chatId = this.chat_id; // 异步查询受理结果期间，对话可能已经切换
    const previous = this.pending_input;
    const same =
      previous !== null &&
      previous.chatId === this.chat_id &&
      previous.kind === kind &&
      JSON.stringify(previous.request) === JSON.stringify(request);
    const status = await this.reconcile_input();
    if (chatId !== this.chat_id) throw new AppError("runtime.cancelled");
    if (same && status?.status === "accepted") return status;
    if (status?.status === "pending" && !same) throw new AppError("runtime.busy");
    if (this.pending_input === null || !same) {
      this.pending_input = {
        chatId: chatId!,
        commandId: crypto.randomUUID(),
        kind,
        request, // 各入口已生成本次命令的独立载荷。
        message,
      };
    }
    const pending = this.pending_input;
    // 命令身份必须先持久化，存储失败直接阻止发送，避免重载后失去幂等依据。
    this.storage.setItem(pending_input_key(pending.chatId), JSON.stringify(pending));
    const result = await this.api.post<AgentInputCommandAck>(path, {
      ...pending.request,
      chatId: pending.chatId,
      commandId: pending.commandId,
    });
    assert_ack_revision(result);
    if (pending.chatId !== this.chat_id || result.status !== "accepted") {
      throw new AppError("runtime.cancelled");
    }
    this.finish_input(pending);
    return result;
  }

  /** 恢复时查询受理状态，查询失败保留命令供下一次重连核对。 */
  private async reconcile_input(): Promise<AgentInputCommandAck | null> {
    const pending = this.pending_input;
    if (pending === null) return null;
    const result = await this.api.post<AgentInputCommandAck>("/api/agent/input-status", {
      chatId: pending.chatId,
      commandId: pending.commandId,
    });
    assert_ack_revision(result);
    if (this.pending_input !== pending || this.chat_id !== pending.chatId) return null;
    if (result.status === "accepted") this.finish_input(pending);
    return result;
  }

  /** 消费已确认命令，只清除仍与该命令一致的草稿。 */
  private finish_input(pending: PendingInputCommand): void {
    if (this.pending_input !== pending) return;
    this.storage.removeItem(pending_input_key(pending.chatId));
    this.pending_input = null;
    const message = pending.message;
    if (message !== null) {
      if (message.text !== "")
        this.input_history = update_agent_input_history(
          this.storage,
          this.input_history,
          message.text,
        );
      const draft = this.draft.read();
      if (draft.pending_uploads === 0 && draft.text.trim() === message.text) {
        this.draft.clear();
        this.input = this.create_input_state(this.input.revision + 1);
        this.emit("input");
      }
    }
  }

  /** 规范输入，命令受理成功后再清理草稿并记录历史。 */
  private readonly send = async (message: AgentMessageInput): Promise<void> => {
    if (this.controls.transport === "restoring" || !this.loaded_once) return;
    const normalized = normalize_agent_message_input(message);
    if (normalized === null) return;
    await this.execute_command("send", () => this.submit_message(normalized));
  };

  /** 转正后的新周期先恢复会话，再提交已经完成上传的原消息。 */
  public async send_after_ready(message: AgentMessageInput): Promise<void> {
    await this.execute_command("send", async () => {
      if (!(await this.wait_for_ready())) {
        return;
      }
      const normalized = normalize_agent_message_input(message);
      if (normalized === null) throw new AppError("runtime.cancelled");
      return this.submit_message(normalized);
    });
  }

  /** 恢复期间订阅连接状态，终态或释放后解除监听。 */
  private wait_for_ready(): Promise<boolean> {
    if (this.controls.transport !== "restoring")
      return Promise.resolve(this.controls.transport === "ready");
    return new Promise((resolve) => {
      const unsubscribe = this.subscribe_controls(() => {
        if (this.controls.transport === "restoring") return;
        unsubscribe();
        resolve(this.controls.transport === "ready");
      });
    });
  }

  /** 普通发送与建项交接共用受理入口和可重试的命令身份。 */
  private submit_message(message: AgentMessageInput): Promise<AgentCommandAck> {
    return this.submit_input("send", "/api/agent/message", message, message);
  }

  /** 规范替换内容，队列事实由后端事件更新。 */
  private readonly update_queued_message = async (
    id: string,
    message: AgentMessageInput,
  ): Promise<void> => {
    const normalized = normalize_agent_message_input(message);
    if (normalized === null) return;
    await this.execute_command("queue_update", () =>
      this.api.post<AgentCommandAck>("/api/agent/queue/update", {
        id,
        message: normalized,
      }),
    );
  };

  /** 提交删除意图，等待后端发布新队列。 */
  private readonly delete_queued_message = async (id: string): Promise<void> => {
    await this.execute_command("queue_delete", () =>
      this.api.post<AgentCommandAck>("/api/agent/queue/delete", { id }),
    );
  };

  /** 复制顺序载荷，避免调用者后续修改影响请求。 */
  private readonly reorder_queued_messages = async (ids: readonly string[]): Promise<void> => {
    await this.execute_command("queue_reorder", () =>
      this.api.post<AgentCommandAck>("/api/agent/queue/reorder", { ids: [...ids] }),
    );
  };

  /** 请求立即发送队列项，发送状态由后端裁决。 */
  private readonly send_queued_message = async (id: string): Promise<void> => {
    await this.execute_command("queue_send", () =>
      this.submit_input("queue_send", "/api/agent/queue/send", { id }),
    );
  };

  /** 分叉沿用持久化命令身份，重连查询受理结果。 */
  private readonly fork_round = async (roundId: string): Promise<void> => {
    await this.execute_command("fork", () =>
      this.submit_input("fork", "/api/agent/round/fork", { roundId }),
    );
  };

  /** 仅在已恢复的空闲会话提交轮次修订内容。 */
  private readonly revise_round = async (
    entry_id: string,
    message: AgentMessageInput,
  ): Promise<void> => {
    if (
      this.controls.transport === "restoring" ||
      !this.loaded_once ||
      this.controls.state === "running"
    ) {
      return;
    }
    const normalized = normalize_agent_message_input(message);
    if (normalized === null) return;
    await this.execute_command("revise", () =>
      this.submit_input("revise", "/api/agent/round/revise", {
        entryId: entry_id,
        message: normalized,
      }),
    );
  };

  /** 继续空闲会话，可附带草稿并在受理后清理。 */
  private readonly continue_chat = async (message?: AgentMessageInput): Promise<void> => {
    if (
      this.controls.transport === "restoring" ||
      !this.loaded_once ||
      this.controls.state === "running"
    ) {
      return;
    }
    let normalized: AgentMessageInput | undefined;
    if (message !== undefined) {
      const candidate = normalize_agent_message_input(message);
      if (candidate === null) return;
      normalized = candidate;
    }
    await this.execute_command("continue", () =>
      this.submit_input(
        "continue",
        "/api/agent/continue",
        normalized === undefined ? {} : { message: normalized },
        normalized ?? null,
      ),
    );
  };

  /** 只把已恢复且后端标记可压缩的空闲会话送入命令串行入口。 */
  private readonly compact_context = async (): Promise<void> => {
    if (
      this.controls.transport !== "ready" ||
      this.controls.state !== "idle" ||
      !this.controls.context.compactable
    ) {
      return;
    }
    await this.execute_command("compact", () =>
      this.api.post<AgentCommandAck>("/api/agent/context/compact"),
    );
  };

  /** 已有对话切换主控模型独立于输入命令槽，运行中修改只影响下一轮。 */
  private readonly select_model = async (input: ModelSelectionInput): Promise<void> => {
    const chatId = this.chat_id;
    if (this.selecting_model || this.controls.transport !== "ready" || chatId === null) return;
    const generation = this.connection_generation;
    this.selecting_model = true;
    try {
      const ack = await this.api.post<AgentCommandAck>("/api/agent/model", {
        chatId,
        ...input,
      });
      if (this.is_current(generation)) await this.reconcile_ack(ack, generation);
    } finally {
      this.selecting_model = false;
    }
  };

  /** 仅运行中的会话接受停止请求。 */
  private readonly stop = async (): Promise<void> => {
    if (this.controls.state !== "running") return;
    await this.execute_command("stop", () => this.api.post<AgentCommandAck>("/api/agent/stop"));
  };

  /** 离场卡片和到期回调都只能回答原问题，命令受理后才停止自动选择。 */
  private readonly resolve_question = async (
    id: string,
    response: AgentQuestionResponse,
  ): Promise<void> => {
    if (this.controls.pendingQuestion?.id !== id || this.controls.transport !== "ready") return;
    try {
      await this.execute_command("question", () => {
        this.countdown.stop();
        return this.api.post<AgentCommandAck>("/api/agent/question/resolve", { id, response });
      });
    } catch (error) {
      this.on_error(error, "question");
    }
  };

  /** 复用连接世代与快照恢复入口。 */
  private readonly reconnect = (): void => {
    this.connect();
  };

  /** 草稿与输入历史由 Store 拥有，组件通过稳定端口读取和更新。 */
  private create_input_state(revision: number): AgentInputState {
    return {
      revision,
      draft: this.draft,
      read_history: () => this.input_history,
      replace_history: (previous_text, next_text) => {
        this.input_history = replace_agent_input_history(
          this.storage,
          this.input_history,
          previous_text,
          next_text,
        );
      },
    };
  }
}

/** SSE 只检查帧类型和修订号，业务字段由同版本后端的共享契约定义。 */
function is_agent_event(value: unknown): value is AgentChatEvent {
  if (!is_json_record(value) || !is_revision(value.revision)) return false;
  if (value.type === "chat_update") return Array.isArray(value.changes);
  return (
    value.type === "snapshot_seed" &&
    is_json_record(value.snapshot) &&
    value.snapshot.revision === value.revision
  );
}

/** SSE 和命令回执共用非负整数修订号。 */
function is_revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 回执修订号用于判断投影是否需要恢复。 */
function assert_ack_revision(ack: AgentCommandAck): void {
  if (!is_revision(ack?.revision)) throw new TypeError("Invalid agent command acknowledgement.");
}

function pending_input_key(chatId: string): string {
  return `${PENDING_INPUT_KEY}:${chatId}`;
}

/** 只恢复本地存储中属于当前对话且身份可识别的命令。 */
function read_pending_input(storage: Storage, chatId: string): PendingInputCommand | null {
  const key = pending_input_key(chatId);
  const scoped = storage.getItem(key);
  const raw = scoped ?? storage.getItem(PENDING_INPUT_KEY);
  if (raw === null) return null;
  let pending: PendingInputCommand;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !is_json_record(value) ||
      value["chatId"] !== chatId ||
      typeof value["commandId"] !== "string" ||
      !is_json_record(value["request"])
    )
      return null;
    const kind = value["kind"];
    if (
      kind !== "send" &&
      kind !== "queue_send" &&
      kind !== "revise" &&
      kind !== "fork" &&
      kind !== "continue"
    )
      return null;
    pending = {
      chatId,
      commandId: value["commandId"],
      kind,
      request: value["request"],
      message: normalize_agent_message_input(value["message"]),
    };
  } catch {
    return null; // 无效 JSON 没有可识别的发送身份，不能恢复执行。
  }
  if (scoped === null) {
    // 已发布版本只持有一条待确认记录。原对话恢复时迁移，保留提交身份。
    storage.setItem(key, raw);
    storage.removeItem(PENDING_INPUT_KEY);
  }
  return pending;
}
