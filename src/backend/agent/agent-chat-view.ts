import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import {
  ToolTask,
  type CommitPublication,
  type ConversationId,
  type ConversationRecord,
  type EntryId,
  type EntryRecord,
  type LiveState,
  type SubmissionRecord,
  type TaskRecord,
  type ToolTaskInput,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { is_json_record } from "../../domain/json";
import type {
  AgentEntry,
  AgentEntryStatus,
  AgentToolEntry,
  AgentUsageSnapshot,
} from "../../shared/agent";
import type { AgentSubagentSummary } from "../../shared/agent-subagent";
import { SUPPORTED_RASTER_IMAGE_MIMES } from "../../shared/image-formats";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  project_assistant_message_parts,
  read_agent_tool_calls,
  read_agent_tool_result_status,
} from "./agent-message";
import { read_agent_input, type AgentInputRecord, type AgentChatData } from "./agent-chat-data";
import { read_agent_compaction_result } from "./agent-compaction";
import {
  AgentSubagentView,
  read_agent_subagent_end,
  read_agent_subagent_start,
  type AgentSubagentEndData,
  type AgentSubagentStartData,
} from "./agent-subagent";

const EMPTY_CONVERSATION_USAGE: AgentUsageSnapshot = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
}); // 尚未产生用量文档时的冻结零值快照

/** 流式与正式响应使用同一任务身份，人工修订使用条目身份。 */
export const assistant_entry_id = (task: number | undefined, entry: number): string =>
  `assistant:${task ?? `entry:${entry}`}`;
const tool_call_entry_id = (recordId: EntryId, callId: string): string =>
  `tool:${recordId}:${callId}`; // 主时间线普通工具条目身份及 1:N 子代理关联键
const subagent_tool_entry_id = (
  recordId: EntryId,
  callId: string,
  conversationId: ConversationId,
): string => `${tool_call_entry_id(recordId, callId)}:${conversationId}`; // 单只子代理平铺展开后的主时间线条目身份
const UNCOMMITTED_ENTRY_ORDER = Number.MAX_SAFE_INTEGER; // 尚无 SDK 条目身份的正文暂居轮次末尾

type TaskRecordValue = TaskRecord<JsonValue, JsonValue, JsonValue>; // SDK 通用任务记录载荷
type Row = { order: number; rank: number; subRank: number; entry: AgentEntry }; // 公开条目及其三级排序坐标（条目序、工具序、批内子代理序）
/** 当前分支可见助手消息中声明的工具调用元信息，用于与工具任务和回执配对。 */
type ToolCallMeta = {
  recordId: EntryId;
  rank: number;
  entry: Pick<AgentToolEntry, "kind" | "id" | "toolName" | "input">;
};
/** 跨分支保留的已启动工具任务事实，供日志记录与运行中条目补齐。 */
type StartedToolTask = Readonly<{
  conversationId: ConversationId;
  assistant: EntryId;
  callId: string;
  startedAt: number;
}>;
export type AgentTimelineChange = { replace: boolean; entries: AgentEntry[] }; // 单次抽取的主时间线变化批次
/** 单只活跃子代理待随主帧广播的时间线变化。 */
export type AgentSubagentViewDelta = Readonly<{
  subagentId: string;
  replace: boolean; // 为 true 时 `entries` 为整条有序时间线，为 false 时仅含增量条目
  entries: AgentEntry[];
}>;

const compare_row = (a: Row, b: Row): number =>
  a.order - b.order || a.rank - b.rank || a.subRank - b.subRank; // 按条目序号、工具声明顺序与批内子代理下标稳定排序

/** 可重建的公开投影。原始事实和查询索引只在这里保存，正文更新不扫描历史。 */
export class AgentChatView {
  public readonly records = new Map<number, EntryRecord>(); // 已读取的 SDK 历史，供分支恢复与修订定位
  public readonly conversations = new Map<ConversationId, ConversationRecord>(); // 分支继承关系，用于计算祖先切点
  public readonly submissions = new Map<number, SubmissionRecord>(); // 产品输入与实际历史条目的关联回执
  public readonly compactions = new Map<number, TaskRecordValue>(); // 公开压缩条目的任务事实
  public live: Readonly<LiveState> = {}; // 活动分支的内存进度，落盘回执不覆盖它。
  public readonly pendingUsages = new Map<number, UsageState>(); // 结算后释放的用量回执
  public usage: AgentUsageSnapshot = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; // 整棵对话树（含分叉与子会话）的累计模型用量
  public readonly subagentStarts = new Map<ConversationId, AgentSubagentStartData>(); // 全部子会话的起始元信息索引
  public readonly subagentEnds = new Map<ConversationId, AgentSubagentEndData>(); // 全部已结算子会话的终态事实索引
  public readonly liveSubagents = new Map<ConversationId, AgentSubagentView>(); // 仅持有当前运行中的子代理实时视图
  public subagents: AgentSubagentSummary[] = []; // 当前活动分支最新批次的子代理摘要（0–4 只）
  private readonly subagentsByToolEntry = new Map<string, ConversationId[]>(); // 主工具调用键到按 `batchIndex` 排序的子会话列表
  private readonly subagentDeltas = new Map<string, AgentSubagentViewDelta>(); // 待随下一次发布推送的子代理增量
  private conversationId: ConversationId | undefined; // 当前投影对应的活动分支身份
  private state!: Readonly<AgentChatData>; // 本次投影采用的已提交产品状态
  private readonly bounds = new Map<number, number>(); // 各祖先分支可见条目的最大身份
  private readonly rows = new Map<string, Row>(); // 当前分支公开条目索引
  private readonly inputSubmissions = new Map<number, SubmissionRecord>(); // 旧历史通过条目身份定位原提交回执
  private readonly compactionSubmissions = new Map<number, number>(); // 写入回执身份到压缩任务身份。
  private readonly toolCalls = new Map<string, ToolCallMeta>(); // 只索引可见的助手记录，以原记录身份配对
  private readonly activeToolTasks = new Map<number, StartedToolTask>(); // 跨分支保留尚未结算的首次启动事实
  private readonly toolImages = new Map<string, readonly Readonly<ImageContent>[]>(); // 已提交工具回执的可见图片索引
  private readonly userRecords = new Map<string, EntryRecord>(); // 轮次状态变化时定位原用户消息
  private readonly changed = new Map<string, AgentEntry>(); // 尚未发布的条目，同一身份只保留最新值
  private readonly pendingRecords = new Set<number>(); // 待在下次 refresh 投影的新提交条目
  private readonly pendingCompactions = new Set<number>(); // 待在下次 refresh 重投影的压缩任务
  private readonly pendingSubagents = new Set<ConversationId>(); // 待在下次 refresh 同步主时间线子行的子会话身份
  private readonly totals = new Map<number, AgentUsageSnapshot>(); // 各分支已计入的用量，历史修订继续保留累计消耗
  private activeRecords: EntryRecord[] = []; // 按 SDK 身份递增维护的当前分支可见记录，避免每次提交全量重排
  private order: string[] = []; // 当前分支公开条目的有序身份列表
  private currentRound: string | undefined; // 按历史顺序推进的当前产品轮次
  private liveId: string | undefined; // 当前流式正文身份，用于处理正文撤回
  private liveMessage: AssistantMessage | undefined; // 上次投影的不可变正文，工具进度变化时仍可复用
  private replace = true; // 下一次发布需要整体替换时间线
  private restoring = false; // 恢复期间先收集条目，结束后统一排序

  /** 仅快照、修订和停止等低频读者需要物化完整数组。 */
  public get entries(): AgentEntry[] {
    return this.order.map((id) => this.rows.get(id)!.entry);
  }
  /** 实例故障只覆盖当前公开轮次，重开投影仍由持久化回执决定。 */
  public fail_round(id: string | null, endedAt: number): void {
    const row = id === null ? undefined : this.rows.get(id);
    if (row?.entry.kind === "user_message" && row.entry.delivery === "round")
      this.put({ ...row.entry, status: "error", endedAt }, row.order);
  }
  /** 祖先分支只公开切点以前的事实。 */
  private visible(conversation: number, id: number): boolean {
    return id <= (this.bounds.get(conversation) ?? -1);
  }
  /** 按 SDK 身份有序返回当前分支完整可见历史，供上下文推导与修订定位。 */
  public branch_records(): readonly EntryRecord[] {
    return this.activeRecords;
  }

  /** 判断外层 `subagent` 工具任务是否仍在运行中，填补 `start` 提交先于 `attach_live_subagent` 的窗口。 */
  private is_tool_task_active(assistantEntryId: EntryId, toolCallId: string): boolean {
    for (const task of this.activeToolTasks.values()) {
      if (task.assistant === assistantEntryId && task.callId === toolCallId) return true;
    }
    return false;
  }

  /** 统一派生单只子代理的状态与结束时间，主时间线子行、右侧摘要与离线详情共用同一口径。 */
  private resolve_subagent_lifecycle(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
  ): Readonly<{ status: AgentEntryStatus; endedAt: number | null }> {
    const end = this.subagentEnds.get(conversationId);
    if (end !== undefined) return { status: end.status, endedAt: end.endedAt };
    if (
      this.liveSubagents.has(conversationId) ||
      this.is_tool_task_active(start.assistantEntryId, start.toolCallId)
    ) {
      return { status: "running", endedAt: null };
    }
    return { status: "stopped", endedAt: null }; // 异常中断缺失终态时与 `AgentSubagentView.load_records` 一致兜底 stopped
  }

  /** 将单只子代理投影为主时间线上的平铺工具行，按 `(order, rank, batchIndex + 1)` 稳定排序。 */
  private project_subagent_row(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
    call: ToolCallMeta,
  ): void {
    const { status, endedAt } = this.resolve_subagent_lifecycle(conversationId, start);
    const entry: AgentToolEntry = {
      kind: "tool_call",
      id: subagent_tool_entry_id(call.recordId, start.toolCallId, conversationId),
      toolName: "subagent",
      input: JsonTool.stringifyStrict({ prompt: start.prompt }),
      subagent: { id: String(conversationId), persona: start.persona },
      createdAt: start.createdAt,
      endedAt,
      imageCount: 0,
      // 子代理详情由点击直达的只读子会话提供，终态用空数组满足 `AgentToolEntry` 联合契约而不重复塞入整批正文。
      ...(status === "running" ? { status, output: null } : { status, output: [] }),
    };
    this.put(entry, call.recordId, call.rank, start.batchIndex + 1);
  }

  /** 若子会话归属当前活动分支的可见工具调用，则投影或原位刷新对应主时间线子行。 */
  private sync_subagent_row(conversationId: ConversationId): void {
    const start = this.subagentStarts.get(conversationId);
    if (start === undefined) return;
    const call = this.toolCalls.get(start.toolCallId);
    if (call === undefined || call.recordId !== start.assistantEntryId) return;
    this.project_subagent_row(conversationId, start, call);
  }

  /** 展开某次 `subagent` 调用关联的全部子代理行。 */
  private project_subagents_for_call(call: ToolCallMeta): void {
    const subIds = this.subagentsByToolEntry.get(call.entry.id);
    if (subIds === undefined || subIds.length === 0) return;
    for (const subId of subIds) {
      const start = this.subagentStarts.get(subId);
      if (start !== undefined) this.project_subagent_row(subId, start, call);
    }
  }

  /** 登记子会话的起始元信息，按 `batchIndex` 归入父调用列表并标记待在下次 `refresh` 同步。 */
  public register_subagent_start(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
  ): void {
    this.subagentStarts.set(conversationId, start);
    const toolCallKey = tool_call_entry_id(start.assistantEntryId, start.toolCallId);
    const list = this.subagentsByToolEntry.get(toolCallKey);
    if (list === undefined) {
      this.subagentsByToolEntry.set(toolCallKey, [conversationId]);
    } else if (!list.includes(conversationId)) {
      list.push(conversationId);
      list.sort(
        (a, b) =>
          this.subagentStarts.get(a)!.batchIndex - this.subagentStarts.get(b)!.batchIndex || a - b,
      );
    }
    this.pendingSubagents.add(conversationId);
  }

  /** 登记子会话的终态事实，标记待在下次 `refresh` 原位定格状态与耗时。 */
  public register_subagent_end(conversationId: ConversationId, end: AgentSubagentEndData): void {
    this.subagentEnds.set(conversationId, end);
    this.pendingSubagents.add(conversationId);
  }

  /** 挂载运行中的子代理实时视图；先登记活跃集合再登记起始元信息，避免短暂误判为已停止。 */
  public attach_live_subagent(view: AgentSubagentView): void {
    this.liveSubagents.set(view.conversationId, view);
    this.register_subagent_start(view.conversationId, view.start);
  }

  /** 摘除已结算子代理的实时视图前先收集最后一批增量，确保前端不会漏收终帧。 */
  public detach_live_subagent(conversationId: ConversationId, stopping = false): void {
    const view = this.liveSubagents.get(conversationId);
    if (view === undefined) return;
    view.refresh_live(stopping);
    this.collect_subagent_change(view);
    this.liveSubagents.delete(conversationId);
    this.pendingSubagents.add(conversationId);
  }

  /** 索引已提交事实并交付本批首次工具启动，后续刷新在提交线外运行。 */
  public observe(publication: CommitPublication): StartedToolTask[] {
    const startedTools: StartedToolTask[] = [];
    const touchedSubagents = new Set<ConversationId>();
    for (const change of publication.changes) {
      if (change.type === "entry") {
        const start = read_agent_subagent_start(change.value);
        if (start !== undefined) {
          this.register_subagent_start(change.value.conversationId, start);
          continue;
        }
        const end = read_agent_subagent_end(change.value);
        if (end !== undefined) {
          this.register_subagent_end(change.value.conversationId, end);
          // 终态条目同步转发给运行中的子视图，确保其首条委派轮次写入终态与均速。
          if (this.liveSubagents.has(change.value.conversationId)) {
            touchedSubagents.add(change.value.conversationId);
          }
          continue;
        }
        if (this.liveSubagents.has(change.value.conversationId)) {
          touchedSubagents.add(change.value.conversationId);
          continue;
        }
        if (this.subagentStarts.has(change.value.conversationId)) continue;
        this.records.set(change.value.id, change.value);
        this.pendingRecords.add(change.value.id);
      } else if (change.type === "conversation") {
        // 仅记录主分支及分叉谱系，task-owned 子会话不进入主分支边界计算。
        if (change.value.owner === undefined) {
          this.conversations.set(change.value.id, change.value);
        }
      } else if (change.type === "submission") {
        this.submissions.set(change.value.id, change.value);
        this.index_input_submission(change.value);
        const taskId = this.compactionSubmissions.get(change.value.id);
        if (taskId !== undefined) this.pendingCompactions.add(taskId);
      } else if (change.type === "task" && change.value.kind === "pi.compaction") {
        if (
          this.liveSubagents.has(change.value.conversationId) ||
          this.subagentStarts.has(change.value.conversationId)
        )
          continue;
        this.compactions.set(change.value.id, change.value);
        this.index_compaction_submission(change.value);
        this.pendingCompactions.add(change.value.id);
      } else if (change.type === "task" && change.value.kind === ToolTask.definition.name) {
        if (this.liveSubagents.has(change.value.conversationId)) {
          touchedSubagents.add(change.value.conversationId);
          continue;
        }
        if (this.subagentStarts.has(change.value.conversationId)) continue;
        const { id, startedAt, state, conversationId } = change.value;
        if (state.status === "terminal") {
          const ended = this.activeToolTasks.get(id);
          this.activeToolTasks.delete(id);
          // 父工具任务结束时，补刷尚未落盘终态的子代理行使其脱离 running 态。
          if (ended !== undefined) {
            for (const subId of this.subagentsByToolEntry.get(
              tool_call_entry_id(ended.assistant, ended.callId),
            ) ?? []) {
              if (!this.subagentEnds.has(subId)) this.pendingSubagents.add(subId);
            }
          }
          continue;
        }
        if (startedAt === undefined || this.activeToolTasks.has(id)) continue;
        const input = change.value.input as ToolTaskInput; // 固定的 SDK 任务类型拥有输入契约。
        if (input.kind !== "model") continue;
        const task = {
          conversationId,
          assistant: input.assistant,
          callId: input.callId,
          startedAt,
        };
        this.activeToolTasks.set(id, task);
        startedTools.push(task);
      } else if (
        change.type === "document" &&
        change.kind === "change" &&
        change.conversationId !== undefined &&
        change.record.kind === "pi.usage"
      ) {
        this.pendingUsages.set(change.conversationId, change.value as UsageState);
      }
    }
    for (const subId of touchedSubagents) {
      const subView = this.liveSubagents.get(subId);
      if (subView === undefined) continue;
      for (const task of subView.observe(publication)) {
        startedTools.push({ conversationId: subId, ...task });
      }
    }
    return startedTools;
  }

  /** 旧用户条目通过输入回执查找产品轮次。 */
  private index_input_submission(submission: SubmissionRecord): void {
    if (
      submission.type === "input" &&
      submission.entry !== undefined &&
      submission.requestId !== undefined
    )
      this.inputSubmissions.set(submission.entry, submission);
  }

  /** 摘要写入晚于任务完成时，按回执身份重投影压缩条目。 */
  private index_compaction_submission(task: TaskRecordValue): void {
    if (task.state.status !== "terminal" || task.state.outcome.status !== "completed") return;
    const result = task.state.outcome.result;
    if (is_json_record(result) && typeof result["submissionId"] === "number")
      this.compactionSubmissions.set(result["submissionId"], task.id);
  }

  /** 首次投影和分支切换重建时间线，其余提交增量更新。 */
  public refresh(
    conversationId: ConversationId,
    state: Readonly<AgentChatData>,
    stopping = false,
  ): void {
    if (conversationId !== this.conversationId) {
      if (this.conversationId === undefined) {
        // 历史从存储初始化，后续提交直接在 observe 更新跨分支的回执索引。
        for (const submission of this.submissions.values()) this.index_input_submission(submission);
        for (const task of this.compactions.values()) this.index_compaction_submission(task);
      }
      this.conversationId = conversationId;
      this.bounds.clear();
      let record = this.conversations.get(conversationId);
      let ceiling = Number.MAX_SAFE_INTEGER;
      this.bounds.set(conversationId, ceiling);
      while (record?.parent !== undefined) {
        ceiling = Math.min(ceiling, record.parent.at);
        this.bounds.set(record.parent.conversationId, ceiling);
        record = this.conversations.get(record.parent.conversationId);
      }
      this.reset(state);
    } else {
      const previous = this.state;
      this.state = state;
      for (const id of [...this.pendingRecords].sort((a, b) => a - b)) {
        const record = this.records.get(id)!;
        if (!this.visible(record.conversationId, id)) continue;
        this.activeRecords.push(record); // SDK 只追加不可变条目，同批按身份排序。
        this.read_record(record);
      }
      // 同批乱序到达的子会话按 `(assistantEntryId, batchIndex)` 升序同步，尽量保持尾部增量追加而不触发整表替换。
      if (this.pendingSubagents.size > 0) {
        const orderedSubIds = [...this.pendingSubagents].sort((a, b) => {
          const sa = this.subagentStarts.get(a);
          const sb = this.subagentStarts.get(b);
          return (
            (sa?.assistantEntryId ?? 0) - (sb?.assistantEntryId ?? 0) ||
            (sa?.batchIndex ?? 0) - (sb?.batchIndex ?? 0) ||
            a - b
          );
        });
        for (const subId of orderedSubIds) this.sync_subagent_row(subId);
      }
      this.read_active_tools();
      if (previous.rounds !== state.rounds) {
        for (const [id, round] of Object.entries(state.rounds)) {
          if (round === previous.rounds[id]) continue;
          const record = this.userRecords.get(id);
          if (record !== undefined) this.read_user(record, this.read_input(record)!);
        }
      }
      // 时间元数据独立提交时也更新对应条目，覆盖刷新期间新任务到达的情况。
      if (previous.compactionStartedAt !== state.compactionStartedAt) {
        for (const [id, startedAt] of Object.entries(state.compactionStartedAt)) {
          if (startedAt !== previous.compactionStartedAt[id])
            this.pendingCompactions.add(Number(id));
        }
      }
      for (const id of this.pendingCompactions) {
        const task = this.compactions.get(id)!;
        if (this.visible(task.conversationId, id)) this.read_compaction(task);
      }
      this.read_live(stopping);
    }
    for (const subView of this.liveSubagents.values()) {
      subView.refresh_live(stopping);
      this.collect_subagent_change(subView);
    }
    this.refresh_subagents();
    for (const [id, state] of this.pendingUsages) {
      const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const usage of Object.values(state.models)) {
        for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const)
          total[key] += usage[key];
      }
      const previous = this.totals.get(id);
      this.usage = { ...this.usage };
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const)
        this.usage[key] += total[key] - (previous?.[key] ?? 0);
      this.totals.set(id, total);
    }
    this.pendingRecords.clear();
    this.pendingCompactions.clear();
    this.pendingSubagents.clear();
    this.pendingUsages.clear();
  }

  /** 恢复和增量共用条目转换。分支替换只在这里清空公开索引。 */
  private reset(state: Readonly<AgentChatData>): void {
    this.state = state;
    this.rows.clear();
    this.toolCalls.clear();
    this.toolImages.clear();
    this.userRecords.clear();
    this.changed.clear();
    this.activeRecords = [...this.records.values()]
      .filter((record) => this.visible(record.conversationId, record.id))
      .sort((a, b) => a.id - b.id);
    this.order = [];
    this.currentRound = undefined;
    this.liveId = undefined;
    this.liveMessage = undefined;
    this.replace = true;
    // 恢复时统一排序一次，避免每个历史压缩条目都触发插入和重排。
    this.restoring = true;
    try {
      for (const record of this.activeRecords) this.read_record(record);
      this.read_active_tools();
      for (const task of this.compactions.values()) {
        if (this.visible(task.conversationId, task.id)) this.read_compaction(task);
      }
      this.read_live();
    } finally {
      this.restoring = false;
    }
    this.order = [...this.rows.keys()];
    this.sort_order();
  }

  /** 工具已实际启动或收到结果后，才有可公开查询的条目。 */
  public tool_entry_id(callId: string): string | undefined {
    const id = this.toolCalls.get(callId)?.entry.id;
    return id !== undefined && this.rows.has(id) ? id : undefined;
  }

  /** 读取单个主分支或子会话已结算的累计消耗，未计入前返回零值。 */
  public read_conversation_usage(conversationId: ConversationId): AgentUsageSnapshot {
    return this.totals.get(conversationId) ?? EMPTY_CONVERSATION_USAGE;
  }

  /** 读取当前公开分支上工具条目的可见图片，分支切换或无图时返回 `undefined`。 */
  public read_tool_image(entry_id: string, index: number): Readonly<ImageContent> | undefined {
    return this.toolImages.get(entry_id)?.[index];
  }

  /** 发布者消费更新，不需要比较上一份完整快照。 */
  public take_change(): AgentTimelineChange {
    const result = { replace: this.replace, entries: [...this.changed.values()] };
    this.replace = false;
    this.changed.clear();
    return result;
  }

  /** 提取全部活跃子代理待发布的条目增量，由 `AgentService` 随同一事件帧广播。 */
  public take_subagent_changes(): AgentSubagentViewDelta[] {
    if (this.subagentDeltas.size === 0) return [];
    const result = [...this.subagentDeltas.values()];
    this.subagentDeltas.clear();
    return result;
  }

  /** 构造单只子代理摘要，直接复用子会话终态事实，与主时间线子行口径一致。 */
  private read_subagent_summary(conversationId: ConversationId): AgentSubagentSummary | undefined {
    const start = this.subagentStarts.get(conversationId);
    if (start === undefined) return undefined;
    const { status, endedAt } = this.resolve_subagent_lifecycle(conversationId, start);
    const liveView = this.liveSubagents.get(conversationId);
    const activity = status === "running" ? (liveView?.current_activity() ?? null) : null;
    return {
      id: String(conversationId),
      persona: start.persona,
      status,
      createdAt: start.createdAt,
      endedAt,
      activity,
    };
  }

  /** 倒序定位当前最新轮次中最后一次已启动子会话的 `subagent` 批调用。 */
  private find_latest_subagent_batch(latestRoundIndex: number): ConversationId[] {
    for (let index = this.activeRecords.length - 1; index >= latestRoundIndex; index--) {
      const record = this.activeRecords[index]!;
      const messages = record.model ?? [];
      for (let msgIndex = messages.length - 1; msgIndex >= 0; msgIndex--) {
        const message = messages[msgIndex]!;
        if (message.role !== "assistant") continue;
        const calls = read_agent_tool_calls(message);
        for (let callIndex = calls.length - 1; callIndex >= 0; callIndex--) {
          const call = calls[callIndex]!;
          if (call.name !== "subagent") continue;
          const ids = this.subagentsByToolEntry.get(tool_call_entry_id(record.id, call.id));
          if (ids !== undefined && ids.length > 0) return ids;
        }
      }
    }
    return [];
  }

  /** 按当前活动分支最新轮次最后一次已启动的 `subagent` 批调用派生右侧列表，分叉或新轮次自动对齐。 */
  private refresh_subagents(): void {
    let latestRoundIndex = -1;
    for (let index = this.activeRecords.length - 1; index >= 0; index--) {
      const input = this.read_input(this.activeRecords[index]!);
      if (input?.delivery === "round") {
        latestRoundIndex = index;
        break;
      }
    }
    if (latestRoundIndex < 0) {
      if (this.subagents.length > 0) this.subagents = [];
      return;
    }
    const next: AgentSubagentSummary[] = [];
    for (const conversationId of this.find_latest_subagent_batch(latestRoundIndex)) {
      const summary = this.read_subagent_summary(conversationId);
      if (summary !== undefined) next.push(summary);
    }
    if (!isDeepStrictEqual(this.subagents, next)) this.subagents = next;
  }

  /** 合并单只活跃子代理在本轮刷新周期内产生的增量或整批替换。 */
  private collect_subagent_change(subView: AgentSubagentView): void {
    const change = subView.take_change();
    if (!change.replace && change.entries.length === 0) return;
    const previous = this.subagentDeltas.get(subView.id);
    if (previous === undefined || change.replace) {
      this.subagentDeltas.set(subView.id, {
        subagentId: subView.id,
        replace: change.replace,
        entries: change.entries,
      });
      return;
    }
    if (previous.replace) {
      this.subagentDeltas.set(subView.id, {
        subagentId: subView.id,
        replace: true,
        entries: subView.entries,
      });
      return;
    }
    const merged = new Map<string, AgentEntry>();
    for (const entry of previous.entries) merged.set(entry.id, entry);
    for (const entry of change.entries) merged.set(entry.id, entry);
    this.subagentDeltas.set(subView.id, {
      subagentId: subView.id,
      replace: false,
      entries: [...merged.values()],
    });
  }

  /** 同一身份原位更新，删除或非尾部顺序变化要求发布完整快照。 */
  private put(entry: AgentEntry, order: number, rank = 0, subRank = 0): void {
    const row = { entry, order, rank, subRank };
    const previous = this.rows.get(entry.id);
    const moved = previous !== undefined && compare_row(previous, row) !== 0;
    if (previous !== undefined && !moved && isDeepStrictEqual(previous.entry, entry)) return;
    this.rows.set(entry.id, row);
    if (this.restoring) return;
    if (previous === undefined) {
      const last = this.order.at(-1);
      this.order.push(entry.id);
      if (last !== undefined && compare_row(this.rows.get(last)!, row) > 0) {
        this.sort_order();
        this.replace = true;
      }
    } else if (moved) {
      const index = this.order.indexOf(entry.id);
      const before = this.order[index - 1];
      const after = this.order[index + 1];
      if (
        (before !== undefined && compare_row(this.rows.get(before)!, row) > 0) ||
        (after !== undefined && compare_row(this.rows.get(after)!, row) < 0)
      ) {
        this.sort_order();
        this.replace = true;
      }
    }
    this.changed.set(entry.id, entry);
  }

  /** 插入、条目移位和分支重建沿用同一顺序。 */
  private sort_order(): void {
    this.order.sort((a, b) => compare_row(this.rows.get(a)!, this.rows.get(b)!));
  }

  /** 移除已撤回的临时正文，并让前端重新取得完整顺序。 */
  private remove(id: string): void {
    if (!this.rows.delete(id)) return;
    this.changed.delete(id);
    this.order = this.order.filter((candidate) => candidate !== id);
    this.replace = true;
  }

  /** 所有投影使用同一新旧输入读取边界。 */
  private read_input(record: EntryRecord): AgentInputRecord | undefined {
    return read_agent_input(record, this.inputSubmissions.get(record.id), this.state);
  }

  /** `hidden` 输入留在模型历史，普通输入与 `steer` 按产品身份展示。 */
  private read_user(record: EntryRecord, input: AgentInputRecord): void {
    if (input.delivery === "hidden") return;
    const createdAt = record.model?.find((message) => message.role === "user")?.timestamp ?? 0;
    const base = {
      kind: "user_message" as const,
      id: input.delivery === "round" ? input.roundId : `user:${record.id}`,
      text: input.message.text,
      createdAt,
    };
    const round = this.state.rounds[input.roundId];
    this.put(
      input.delivery === "steer"
        ? { ...base, delivery: "steer", status: "success", endedAt: createdAt }
        : {
            ...base,
            delivery: "round",
            status: round?.status ?? "running",
            endedAt: round?.endedAt ?? null,
            averageTokensPerSecond: round?.averageTokensPerSecond ?? null,
          },
      record.id,
    );
    if (input.delivery === "round") this.userRecords.set(input.roundId, record);
  }

  /** 按历史顺序转换消息，工具结果归回原调用及其所属轮次。 */
  private read_record(record: EntryRecord): void {
    const input = this.read_input(record);
    if (input !== undefined && input.delivery !== "hidden") {
      this.currentRound = input.roundId;
      this.read_user(record, input);
    }
    if (this.currentRound === undefined) return;
    for (const message of record.model ?? []) {
      if (message.role === "assistant") {
        const id = assistant_entry_id(record.byTaskId, record.id);
        const parts = project_assistant_message_parts(message);
        if (parts !== null) {
          this.put(
            {
              kind: "assistant_message",
              id,
              parts,
              status:
                message.stopReason === "error"
                  ? "error"
                  : message.stopReason === "aborted"
                    ? "stopped"
                    : "success",
              createdAt: message.timestamp,
            },
            record.id,
          );
        }
        if (parts === null) this.remove(id);
        for (const [index, call] of read_agent_tool_calls(message).entries()) {
          const meta: ToolCallMeta = {
            recordId: record.id,
            rank: index + 1, // 同一助手条目先排正文，工具按声明顺序排列。
            entry: {
              kind: "tool_call",
              id: tool_call_entry_id(record.id, call.id),
              toolName: call.name,
              input: JsonTool.stringifyStrict(call.arguments),
            },
          };
          this.toolCalls.set(call.id, meta);
          if (call.name === "subagent") this.project_subagents_for_call(meta);
        }
      } else if (message.role === "toolResult") {
        const call = this.toolCalls.get(message.toolCallId);
        if (call === undefined) continue;
        // `subagent` 已有子会话时以 1:N 平铺子行为准，仅零子会话失败或取消时回退单条普通工具行。
        if (
          call.entry.toolName === "subagent" &&
          (this.subagentsByToolEntry.get(call.entry.id)?.length ?? 0) > 0
        ) {
          continue;
        }
        const status = read_agent_tool_result_status(record, message);
        const duration = message.durationMs;
        const timed = duration !== undefined && Number.isFinite(duration) && duration >= 0;
        const createdAt = timed
          ? Math.max(0, Math.round(message.timestamp - duration))
          : message.timestamp;
        const endedAt = timed ? message.timestamp : null;
        const images = message.content.filter(
          (part): part is ImageContent =>
            part.type === "image" &&
            part.data.length > 0 &&
            SUPPORTED_RASTER_IMAGE_MIMES.has(part.mimeType),
        );
        if (images.length > 0) this.toolImages.set(call.entry.id, images);
        this.put(
          {
            ...call.entry,
            status,
            createdAt,
            endedAt,
            output: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
            imageCount: images.length,
          },
          call.recordId,
          call.rank,
        );
      }
    }
  }

  /** 先读可见历史，再补上已启动且尚无公开条目的普通工具。 */
  private read_active_tools(): void {
    for (const task of this.activeToolTasks.values()) {
      const call = this.toolCalls.get(task.callId);
      if (call?.recordId !== task.assistant) continue;
      // `subagent` 由子会话按 1:N 展开，跳过占位行避免建会话后删占位引发整表替换与界面闪烁。
      if (call.entry.toolName === "subagent") continue;
      if (this.rows.has(call.entry.id)) continue;
      this.put(
        {
          ...call.entry,
          status: "running",
          output: null,
          imageCount: 0,
          createdAt: task.startedAt,
          endedAt: null,
        },
        call.recordId,
        call.rank,
      );
    }
  }

  /** 选择切点时隐藏运行块，确认摘要范围后公开，失败保留诊断条目。 */
  private read_compaction(task: TaskRecordValue): void {
    const { status } = read_agent_compaction_result(task, this.submissions);
    const startedAt = this.state.compactionStartedAt[task.id];
    const id = `compaction:${task.id}`;
    if (
      status === "skipped" ||
      (startedAt === undefined &&
        (status === "stopped" || (status === "running" && task.state.status !== "terminal")))
    ) {
      this.remove(id);
      return;
    }
    this.put({ kind: "context_compaction", id, createdAt: startedAt ?? null, status }, task.id);
  }

  /** 流式正文沿用任务身份，正式条目以 SDK 排序身份接替临时位置。 */
  private read_live(stopping = false): void {
    const live = this.live;
    // 停止后冻结临时正文，SDK 最终回执仍可替换或撤回该条目。
    if (stopping && live.generation !== undefined) return;
    const message = live.generation?.message as AssistantMessage | undefined;
    const nextId =
      live.run && message && this.currentRound !== undefined
        ? assistant_entry_id(live.run.taskId, 0)
        : undefined;
    if (this.liveId === nextId && this.liveMessage === message) return;
    this.liveMessage = message;
    const parts = message === undefined ? null : project_assistant_message_parts(message);
    if (
      this.liveId !== undefined &&
      (this.liveId !== nextId || parts === null) &&
      this.rows.get(this.liveId)?.order === UNCOMMITTED_ENTRY_ORDER
    ) {
      this.remove(this.liveId);
    }
    this.liveId = nextId;
    if (nextId === undefined || message === undefined || parts === null) return;
    this.put(
      {
        kind: "assistant_message",
        id: nextId,
        parts,
        status: "running",
        createdAt: message.timestamp,
      },
      UNCOMMITTED_ENTRY_ORDER,
    );
  }
}
