import {
  ToolTask,
  type CommitPublication,
  type ConversationId,
  type ConversationRecord,
  type EntryRecord,
  type SubmissionRecord,
  type TaskRecord,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { is_json_record } from "../../domain/json";
import type {
  AgentRunOutputSnapshot,
  AgentToolEntry,
  AgentUsageSnapshot,
} from "../../shared/agent";
import {
  AGENT_SUBAGENT_PERSONA_IDS,
  type AgentSubagentPersonaId,
  type AgentSubagentSummary,
} from "../../shared/agent-subagent";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  AgentTimeline,
  compare_row,
  tool_call_entry_id,
  type StartedToolTask,
  type ToolCallMeta,
  type AgentTimelineChange,
} from "./agent-timeline";
import { read_agent_input, type AgentInputRecord, type AgentChatData } from "./agent-chat-data";
import { read_agent_compaction_result } from "./agent-compaction";
import {
  AGENT_SUBAGENT_START_ENTRY_KIND,
  AgentSubagentView,
  read_agent_subagent_end,
  type AgentSubagentEndData,
  type AgentSubagentStartData,
} from "./agent-subagent";

const EMPTY_CONVERSATION_USAGE: AgentUsageSnapshot = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
}); // 尚未产生用量文档时的冻结零值快照

type TaskRecordValue = TaskRecord<JsonValue, JsonValue, JsonValue>; // SDK 通用任务记录载荷
type AgentSubagentViewDelta = AgentTimelineChange & { subagentId: string }; // 附带子会话身份的时间线增量帧

/** 可重建的公开投影。原始事实和查询索引只在这里保存，正文更新不扫描历史。 */
export class AgentChatView extends AgentTimeline {
  public readonly records = new Map<number, EntryRecord>(); // 已读取的 SDK 历史，供分支恢复与修订定位
  public readonly conversations = new Map<ConversationId, ConversationRecord>(); // 分支继承关系，用于计算祖先切点
  public readonly submissions = new Map<number, SubmissionRecord>(); // 产品输入与实际历史条目的关联回执
  public readonly compactions = new Map<number, TaskRecordValue>(); // 公开压缩条目的任务事实
  public readonly pendingUsages = new Map<number, UsageState>(); // 结算后释放的用量回执
  public usage: AgentUsageSnapshot = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }; // 整棵对话树（含分叉与子会话）的累计模型用量
  public readonly subagentStarts = new Map<ConversationId, AgentSubagentStartData>(); // 全部子会话的起始元信息索引
  private readonly subagentEnds = new Map<ConversationId, AgentSubagentEndData>(); // 全部已结算子会话的终态事实索引
  public readonly liveSubagents = new Map<ConversationId, AgentSubagentView>(); // 仅持有当前运行中的子代理实时视图
  private readonly subagentsByToolEntry = new Map<string, ConversationId[]>(); // 父调用关联的子会话，顺序由时间线统一决定
  private readonly latestByPersona = new Map<
    AgentSubagentPersonaId,
    { conversationId: ConversationId; entry: AgentToolEntry }
  >(); // 当前分支每个角色最后一行，流式更新无需回扫历史。
  private readonly detachedChanges: AgentSubagentViewDelta[] = []; // 已摘除视图尚未交付的终帧
  private conversationId: ConversationId | undefined; // 当前投影对应的活动分支身份
  private state!: Readonly<AgentChatData>; // 本次投影采用的已提交产品状态
  private readonly bounds = new Map<number, number>(); // 各祖先分支可见条目的最大身份
  private readonly inputSubmissions = new Map<number, SubmissionRecord>(); // 旧历史通过条目身份定位原提交回执
  private readonly compactionSubmissions = new Map<number, number>(); // 写入回执身份到压缩任务身份。
  private readonly userRecords = new Map<string, EntryRecord>(); // 轮次状态变化时定位原用户消息
  private readonly pendingRecords = new Set<number>(); // 待在下次 refresh 投影的新提交条目
  private readonly pendingCompactions = new Set<number>(); // 待在下次 refresh 重投影的压缩任务
  private readonly pendingSubagentCalls = new Set<string>(); // 同批多次启动与结算只刷新一次父调用。
  private readonly totals = new Map<number, AgentUsageSnapshot>(); // 各分支已计入的用量，历史修订继续保留累计消耗
  private activeRecords: EntryRecord[] = []; // 按 SDK 身份递增维护的当前分支可见记录，避免每次提交全量重排
  private currentRound: string | undefined; // 按历史顺序推进的当前产品轮次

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

  /** 终态以提交记录为准，缺少终态且没有实时视图时按中断处理。 */
  private project_subagent_row(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
    call: ToolCallMeta,
  ): void {
    const end = this.subagentEnds.get(conversationId);
    const status = end?.status ?? (this.liveSubagents.has(conversationId) ? "running" : "stopped");
    call.expanded = true;
    const entry: AgentToolEntry = {
      kind: "tool_call",
      id: `${call.entry.id}:${conversationId}`,
      toolName: "subagent",
      input: JsonTool.stringifyStrict({ prompt: start.prompt }),
      subagent: { id: String(conversationId), persona: start.persona },
      createdAt: start.createdAt,
      endedAt: end?.endedAt ?? null,
      imageCount: 0,
      // 详情从子会话读取，避免在每一行重复整批回执。
      ...(status === "running" ? { status, output: null } : { status, output: [] }),
    };
    this.put(entry, call.recordId, call.rank, start.batchIndex + 1);
    // 较早启动的任务可能更晚结算，角色入口始终按主时间线顺序选择。
    const previous = this.latestByPersona.get(start.persona);
    if (!previous || compare_row(this.rows.get(previous.entry.id)!, this.rows.get(entry.id)!) <= 0)
      this.latestByPersona.set(start.persona, { conversationId, entry });
  }

  /** 新声明、批内增量与分支重建共用同一展开顺序。 */
  private readonly project_subagents_for_call = (call: ToolCallMeta): void => {
    for (const id of this.subagentsByToolEntry.get(call.entry.id) ?? []) {
      this.project_subagent_row(id, this.subagentStarts.get(id)!, call);
    }
  };

  /** 子会话可能乱序启动。在父调用内按输入顺序登记，避免追加时触发整条时间线替换。 */
  public register_subagent_start(
    conversationId: ConversationId,
    start: AgentSubagentStartData,
  ): void {
    this.subagentStarts.set(conversationId, start);
    const toolCallKey = tool_call_entry_id(start.assistantEntryId, start.toolCallId);
    const list = this.subagentsByToolEntry.get(toolCallKey) ?? [];
    list.push(conversationId);
    list.sort(
      (a, b) => this.subagentStarts.get(a)!.batchIndex - this.subagentStarts.get(b)!.batchIndex,
    );
    this.subagentsByToolEntry.set(toolCallKey, list);
  }

  /** 登记子会话的终态事实，标记待在下次 `refresh` 原位定格状态与耗时。 */
  public register_subagent_end(conversationId: ConversationId, end: AgentSubagentEndData): void {
    this.subagentEnds.set(conversationId, end);
    const view = this.liveSubagents.get(conversationId);
    if (view) {
      view.update_round(end);
      this.pendingSubagentCalls.add(view.start.toolCallId);
    }
  }

  /** 创建事务成功后一起登记入口和详情，避免首次点击把刚启动的任务当成离线历史。 */
  public attach_live_subagent(view: AgentSubagentView): void {
    this.register_subagent_start(view.conversationId, view.start);
    this.liveSubagents.set(view.conversationId, view);
    this.pendingSubagentCalls.add(view.start.toolCallId);
  }

  /** 摘除已结算子代理的实时视图前先收集最后一批增量，确保前端不会漏收终帧。 */
  public detach_live_subagent(conversationId: ConversationId, stopping = false): void {
    const view = this.liveSubagents.get(conversationId);
    if (view === undefined) return;
    view.refresh_live(stopping);
    const delta = view.take_change();
    if (delta.replace || delta.entries.length)
      this.detachedChanges.push({ subagentId: view.id, ...delta });
    this.liveSubagents.delete(conversationId);
    if (!this.subagentEnds.has(conversationId))
      this.pendingSubagentCalls.add(view.start.toolCallId);
  }

  /** 索引已提交事实并交付本批首次工具启动，后续刷新在提交线外运行。 */
  public observe(publication: CommitPublication): StartedToolTask[] {
    const startedTools: StartedToolTask[] = [];
    // 同一次提交可能跨会话。每条记录只分发一次，只有工具状态变化的会话也要刷新。
    const pending = new Map<AgentSubagentView, EntryRecord[]>();
    for (const change of publication.changes) {
      if (change.type === "entry") {
        // `run_subagent` 会在创建完成时用原始委派信息挂载实时视图。
        if (change.value.kind === AGENT_SUBAGENT_START_ENTRY_KIND) continue;
        const end = read_agent_subagent_end(change.value);
        if (end) {
          this.register_subagent_end(change.value.conversationId, end);
          continue;
        }
        const sub = this.liveSubagents.get(change.value.conversationId);
        if (sub) {
          const entries = pending.get(sub) ?? [];
          entries.push(change.value);
          pending.set(sub, entries);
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
        if (this.subagentStarts.has(change.value.conversationId)) continue;
        this.submissions.set(change.value.id, change.value);
        this.index_input_submission(change.value);
        const taskId = this.compactionSubmissions.get(change.value.id);
        if (taskId !== undefined) this.pendingCompactions.add(taskId);
      } else if (change.type === "task" && change.value.kind === "pi.compaction") {
        if (this.subagentStarts.has(change.value.conversationId)) continue;
        this.compactions.set(change.value.id, change.value);
        this.index_compaction_submission(change.value);
        this.pendingCompactions.add(change.value.id);
      } else if (change.type === "task" && change.value.kind === ToolTask.definition.name) {
        const sub = this.liveSubagents.get(change.value.conversationId);
        if (!sub && this.subagentStarts.has(change.value.conversationId)) continue;
        if (sub && !pending.has(sub)) pending.set(sub, []);
        const started = (sub ?? this).observe_tool(change.value);
        if (started) startedTools.push(started);
      } else if (
        change.type === "document" &&
        change.kind === "change" &&
        change.conversationId !== undefined &&
        change.record.kind === "pi.usage"
      ) {
        this.pendingUsages.set(change.conversationId, change.value as UsageState);
      }
    }
    for (const [view, entries] of pending) view.apply_entries(entries);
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
    const branchChanged = conversationId !== this.conversationId;
    if (branchChanged) {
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
      // 已声明的调用先展开子会话，避免同批父回执重复插入。新声明由 `read_record` 直接展开。
      for (const id of this.pendingSubagentCalls) {
        const call = this.toolCalls.get(id);
        if (call) this.project_subagents_for_call(call);
      }
      for (const id of [...this.pendingRecords].sort((a, b) => a - b)) {
        const record = this.records.get(id)!;
        if (!this.visible(record.conversationId, id)) continue;
        this.activeRecords.push(record); // SDK 只追加不可变条目，同批按身份排序。
        this.read_record(record);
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
      if (this.currentRound !== undefined) this.refresh_live(stopping);
    }
    for (const view of this.liveSubagents.values()) view.refresh_live(stopping);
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
    this.pendingSubagentCalls.clear();
    this.pendingUsages.clear();
  }

  /** 角色入口只读取当前分支最新的委派。脚本尾行独立于提交更新，发布时按工具身份合并。 */
  public read_subagents(outputs: AgentRunOutputSnapshot): AgentSubagentSummary[] {
    return AGENT_SUBAGENT_PERSONA_IDS.flatMap((persona) => {
      const latest = this.latestByPersona.get(persona);
      if (!latest) return [];
      const { conversationId, entry } = latest;
      const { status, createdAt, endedAt } = entry;
      let activity: string | null = null;
      if (status === "running") {
        const tool = this.liveSubagents.get(conversationId)?.current_running_tool();
        if (tool) {
          const line = outputs[tool.entryId]?.line;
          activity = line ? tool.toolName + " · " + line : tool.toolName;
        }
      }
      return { id: String(conversationId), persona, status, createdAt, endedAt, activity };
    });
  }

  /** 恢复和增量共用条目转换。分支替换只在这里清空公开索引。 */
  private reset(state: Readonly<AgentChatData>): void {
    this.state = state;
    this.latestByPersona.clear();
    this.userRecords.clear();
    this.activeRecords = [...this.records.values()]
      .filter((record) => this.visible(record.conversationId, record.id))
      .sort((a, b) => a.id - b.id);
    this.currentRound = undefined;
    this.rebuild(() => {
      for (const record of this.activeRecords) this.read_record(record);
      this.read_active_tools();
      for (const task of this.compactions.values()) {
        if (this.visible(task.conversationId, task.id)) this.read_compaction(task);
      }
      if (this.currentRound !== undefined) this.refresh_live();
    });
  }

  /** 读取单个主分支或子会话已结算的累计消耗，未计入前返回零值。 */
  public read_conversation_usage(conversationId: ConversationId): AgentUsageSnapshot {
    return this.totals.get(conversationId) ?? EMPTY_CONVERSATION_USAGE;
  }

  /** 与主时间线在同一发布点提取变化，连续刷新由各时间线按条目身份合并。 */
  public take_subagent_changes(): AgentSubagentViewDelta[] {
    const changes = this.detachedChanges.splice(0);
    for (const view of this.liveSubagents.values()) {
      const delta = view.take_change();
      if (delta.replace || delta.entries.length) changes.push({ subagentId: view.id, ...delta });
    }
    return changes;
  }

  /** 所有投影使用同一新旧输入读取边界。 */
  private read_input(record: EntryRecord): AgentInputRecord | undefined {
    return read_agent_input(record, this.inputSubmissions.get(record.id), this.state);
  }

  /** `hidden` 输入留在模型历史，普通输入与 `steer` 按产品身份展示。 */
  private read_user(record: EntryRecord, input: AgentInputRecord): void {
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
    this.read_messages(record, this.project_subagents_for_call);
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
}
