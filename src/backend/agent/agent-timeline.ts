import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  EntryId,
  EntryRecord,
  LiveState,
  TaskRecord,
  ToolTaskInput,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AgentEntry, AgentToolEntry } from "../../shared/agent";
import { SUPPORTED_RASTER_IMAGE_MIMES } from "../../shared/image-formats";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  project_assistant_message_parts,
  read_agent_tool_calls,
  read_agent_tool_result_status,
} from "./agent-message";

/** 流式与正式响应使用同一任务身份，人工修订使用条目身份。 */
export const assistant_entry_id = (task: number | undefined, entry: number): string =>
  `assistant:${task ?? `entry:${entry}`}`;
export const tool_call_entry_id = (recordId: EntryId, callId: string): string =>
  `tool:${recordId}:${callId}`; // 同一调用在工具回执和子代理索引中使用相同身份
const UNCOMMITTED_ENTRY_ORDER = Number.MAX_SAFE_INTEGER; // 尚无 SDK 条目身份的正文暂居轮次末尾

type TaskRecordValue = TaskRecord<JsonValue, JsonValue, JsonValue>; // SDK 通用任务记录载荷
type Row = { order: number; rank: number; subRank: number; entry: AgentEntry }; // 公开条目及其三级排序坐标（条目序、工具序、批内子代理序）
/** 当前分支可见助手消息中声明的工具调用元信息，用于与工具任务和回执配对。 */
export type ToolCallMeta = {
  recordId: EntryId;
  expanded?: boolean; // 已展开为子会话的调用不再重复展示整批回执
  rank: number;
  entry: Pick<AgentToolEntry, "kind" | "id" | "toolName" | "input">;
};
/** 跨分支保留的已启动工具任务事实，供日志记录与运行中条目补齐。 */
export type StartedToolTask = Readonly<{
  conversationId: ConversationId;
  assistant: EntryId;
  callId: string;
  startedAt: number;
}>;
export type AgentTimelineChange = { replace: boolean; entries: AgentEntry[] }; // 重排时交付完整时间线，其余只交付增量
export const compare_row = (a: Row, b: Row): number =>
  a.order - b.order || a.rank - b.rank || a.subRank - b.subRank; // 按条目序号、工具声明顺序与批内子代理下标稳定排序

/** 每个会话独立维护公开条目、工具配对和流式草稿，分支与委派关系由各自的视图处理。 */
export class AgentTimeline {
  public live: Readonly<LiveState> = {}; // 活动分支的内存进度，落盘回执不覆盖它。
  protected readonly rows = new Map<string, Row>(); // 当前分支公开条目索引
  protected readonly toolCalls = new Map<string, ToolCallMeta>(); // 只索引可见的助手记录，以原记录身份配对
  private readonly activeToolTasks = new Map<number, StartedToolTask>(); // 跨分支保留尚未结算的首次启动事实
  private readonly toolImages = new Map<string, readonly Readonly<ImageContent>[]>(); // 已提交工具回执的可见图片索引
  private readonly changed = new Map<string, AgentEntry>(); // 尚未发布的条目，同一身份只保留最新值
  protected order: string[] = []; // 当前分支公开条目的有序身份列表
  private liveId: string | undefined; // 当前流式正文身份，用于处理正文撤回
  private liveMessage: AssistantMessage | undefined; // 上次投影的不可变正文，工具进度变化时仍可复用
  private replace = false; // 下一次发布需要整体替换时间线
  private restoring = false; // 恢复期间先收集条目，结束后统一排序

  /** 子会话为条目加前缀，避免并发脚本的输出和图片串到其他时间线。 */
  public constructor(private readonly prefix = "") {}

  /** 仅快照、修订和停止等低频读者需要物化完整数组。 */
  public get entries(): AgentEntry[] {
    return this.order.map((id) => this.rows.get(id)!.entry);
  }

  /** 切换分支只重建可见条目，保留仍在执行的工具任务。 */
  protected rebuild(project: () => void): void {
    this.rows.clear();
    this.toolCalls.clear();
    this.toolImages.clear();
    this.changed.clear();
    this.liveId = undefined;
    this.liveMessage = undefined;
    this.replace = true;
    this.restoring = true;
    try {
      project();
    } finally {
      this.restoring = false;
    }
    this.order = [...this.rows.keys()];
    this.sort_order();
  }

  /** 调用方按会话分发 `ToolTask`。只记录首次启动，终态由工具回执决定。 */
  public observe_tool({
    id,
    startedAt,
    state,
    conversationId,
    input,
  }: TaskRecordValue): StartedToolTask | undefined {
    if (state.status === "terminal") {
      this.activeToolTasks.delete(id);
      return undefined;
    }
    if (startedAt === undefined || this.activeToolTasks.has(id)) return undefined;
    const call = input as ToolTaskInput; // 只接收 SDK 的 `ToolTask`。
    if (call.kind !== "model") return undefined;
    const task = { conversationId, assistant: call.assistant, callId: call.callId, startedAt };
    this.activeToolTasks.set(id, task);
    return task;
  }

  /** 工具已实际启动或收到结果后，才有可公开查询的条目。 */
  public tool_entry_id(callId: string): string | undefined {
    const id = this.toolCalls.get(callId)?.entry.id;
    return id !== undefined && this.rows.has(id) ? id : undefined;
  }

  /** 读取当前公开分支上工具条目的可见图片，分支切换或无图时返回 `undefined`。 */
  public read_tool_image(entry_id: string, index: number): Readonly<ImageContent> | undefined {
    return this.toolImages.get(entry_id)?.[index];
  }

  /** 发布者消费更新，不需要比较上一份完整快照。 */
  public take_change(): AgentTimelineChange {
    const result = {
      replace: this.replace,
      entries: this.replace ? this.entries : [...this.changed.values()],
    };
    this.replace = false;
    this.changed.clear();
    return result;
  }

  /** 同一身份原位更新，删除或非尾部顺序变化要求发布完整快照。 */
  protected put(entry: AgentEntry, order: number, rank = 0, subRank = 0): void {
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
  protected remove(id: string): void {
    if (!this.rows.delete(id)) return;
    this.changed.delete(id);
    this.order = this.order.filter((candidate) => candidate !== id);
    this.replace = true;
  }

  /** 助手正文与工具按声明顺序展示，回执按调用身份归位。 */
  protected read_messages(record: EntryRecord, expand?: (call: ToolCallMeta) => void): void {
    for (const message of record.model ?? []) {
      if (message.role === "assistant") {
        const id = this.prefix + assistant_entry_id(record.byTaskId, record.id);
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
        } else this.remove(id);
        for (const [index, call] of read_agent_tool_calls(message).entries()) {
          const meta: ToolCallMeta = {
            recordId: record.id,
            rank: index + 1, // 同一助手条目先排正文，工具按声明顺序排列。
            entry: {
              kind: "tool_call",
              id: this.prefix + tool_call_entry_id(record.id, call.id),
              toolName: call.name,
              input: JsonTool.stringifyStrict(call.arguments),
            },
          };
          this.toolCalls.set(call.id, meta);
          if (call.name === "subagent") expand?.(meta);
        }
      } else if (message.role === "toolResult") {
        const call = this.toolCalls.get(message.toolCallId);
        if (!call || call.expanded) continue;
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
  protected read_active_tools(): void {
    for (const task of this.activeToolTasks.values()) {
      const call = this.toolCalls.get(task.callId);
      if (call?.recordId !== task.assistant) continue;
      // 等待子会话启动后直接展示各项，提前插入占位行会导致整表替换。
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

  /** 流式正文沿用任务身份，正式条目以 SDK 排序身份接替临时位置。 */
  public refresh_live(stopping = false): void {
    const live = this.live;
    // 停止后冻结临时正文，SDK 最终回执仍可替换或撤回该条目。
    if (stopping && live.generation !== undefined) return;
    const message = live.generation?.message as AssistantMessage | undefined;
    const nextId =
      live.run && message ? this.prefix + assistant_entry_id(live.run.taskId, 0) : undefined;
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
