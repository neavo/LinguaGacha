import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import {
  ToolTask,
  type CommitPublication,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type LiveState,
  type ToolTaskInput,
} from "@earendil-works/pi-durable";
import { is_json_record, type JsonRecord } from "../../domain/json";
import type { AgentEntry, AgentToolEntry } from "../../shared/agent";
import {
  AGENT_SUBAGENT_PERSONA_IDS,
  is_agent_subagent_persona_id,
  type AgentSubagentPersonaId,
} from "../../shared/agent-subagent";
import { SUPPORTED_RASTER_IMAGE_MIMES } from "../../shared/image-formats";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  project_assistant_message_parts,
  read_agent_tool_calls,
  read_agent_tool_result_status,
} from "./agent-message";

export const AGENT_SUBAGENT_START_ENTRY_KIND = "linguagacha.subagent.start";
export const AGENT_SUBAGENT_MAX_TURNS = 30; // 宿主硬上限，防止子代理在隔离会话内死循环
export const AGENT_SUBAGENT_RESULT_MAX_BYTES = 16 * 1024; // 超过阈值时截断并将完整正文落盘至专属目录

/** 随子会话首条条目持久化，替代主会话双写，支撑重启与分叉重建。 */
export type AgentSubagentStartData = Readonly<{
  persona: AgentSubagentPersonaId;
  workDir: string;
  toolCallId: string;
  parentConversationId: ConversationId;
  assistantEntryId: EntryId;
  prompt: string;
  createdAt: number;
}>;

/** 读取并校验子会话起始元数据；非子代理起始条目返回 `undefined`。 */
export function read_agent_subagent_start(
  entry: EntryRecord | undefined,
): AgentSubagentStartData | undefined {
  if (entry?.kind !== AGENT_SUBAGENT_START_ENTRY_KIND || !is_json_record(entry.data)) {
    return undefined;
  }
  const {
    persona,
    workDir,
    toolCallId,
    parentConversationId,
    assistantEntryId,
    prompt,
    createdAt,
  } = entry.data;
  if (
    !is_agent_subagent_persona_id(persona) ||
    typeof workDir !== "string" ||
    workDir === "" ||
    typeof toolCallId !== "string" ||
    toolCallId === "" ||
    typeof parentConversationId !== "number" ||
    typeof assistantEntryId !== "number" ||
    typeof prompt !== "string" ||
    typeof createdAt !== "number"
  ) {
    return undefined;
  }
  return {
    persona,
    workDir,
    toolCallId,
    parentConversationId: parentConversationId as ConversationId,
    assistantEntryId: assistantEntryId as EntryId,
    prompt,
    createdAt,
  };
}

/** 计算子代理在主对话时间线上对应的工具条目身份。 */
export function subagent_main_tool_entry_id(assistantEntryId: EntryId, toolCallId: string): string {
  return `tool:${assistantEntryId}:${toolCallId}`;
}

type PoolWaiter = {
  resolve: (lease: AgentSubagentSlotLease) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

export type AgentSubagentSlotLease = Readonly<{
  persona: AgentSubagentPersonaId;
  release: () => void;
}>;

/** 四槽随机角色信号量：同屏并发最多 4 只且绝不重样，超额平滑排队并响应取消。 */
export class AgentSubagentPool {
  private readonly available = new Set<AgentSubagentPersonaId>(AGENT_SUBAGENT_PERSONA_IDS);
  private readonly waiters: PoolWaiter[] = [];

  /** 随机认领一位空闲女主；全满时排队，取消信号立即移出队列并拒绝。 */
  public acquire(signal: AbortSignal): Promise<AgentSubagentSlotLease> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.available.size > 0) {
      const list = [...this.available];
      const persona = list[Math.floor(Math.random() * list.length)]!;
      this.available.delete(persona);
      return Promise.resolve(this.create_lease(persona));
    }
    return new Promise<AgentSubagentSlotLease>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      const waiter: PoolWaiter = {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      };
      this.waiters.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 归还槽位时直接交接给队首等待者，保证并发峰值期间零空转。 */
  private create_lease(persona: AgentSubagentPersonaId): AgentSubagentSlotLease {
    let released = false;
    return {
      persona,
      release: () => {
        if (released) return;
        released = true;
        const next = this.waiters.shift();
        if (next !== undefined) {
          next.cleanup();
          next.resolve(this.create_lease(persona));
          return;
        }
        this.available.add(persona);
      },
    };
  }
}

const SUBAGENT_UNCOMMITTED_ORDER = Number.MAX_SAFE_INTEGER; // 流式草稿恒排在已提交条目之后
type SubRow = { order: number; rank: number; entry: AgentEntry }; // 同一条目的排序坐标与快照
type SubToolMeta = {
  recordId: EntryId;
  rank: number;
  entry: Pick<AgentToolEntry, "kind" | "id" | "toolName" | "input">;
};
type SubActiveTool = Readonly<{
  assistant: EntryId;
  callId: string;
  startedAt: number;
}>;
export type AgentSubagentTimelineChange = {
  replace: boolean; // 为 true 时 `entries` 为整条有序时间线，为 false 时仅含本次增量
  entries: AgentEntry[];
};

const compare_row = (a: SubRow, b: SubRow): number => a.order - b.order || a.rank - b.rank; // 按记录序号与工具声明顺序稳定排序

/** 生成子代理助手条目的全局唯一身份，隔离主会话与其他并发子代理。 */
function subagent_assistant_entry_id(
  conversationId: ConversationId,
  task: number | undefined,
  entry: number,
): string {
  return `sub:${conversationId}:assistant:${task ?? `entry:${entry}`}`;
}

/** 生成子代理工具条目的全局唯一身份，供多路 `runOutput` 与图片接口索引。 */
function subagent_tool_entry_id(
  conversationId: ConversationId,
  recordId: EntryId,
  callId: string,
): string {
  return `sub:${conversationId}:tool:${recordId}:${callId}`;
}

/** 单个子会话的只读时间线投影器：既供运行中实时流式刷新，也供历史按需投影。 */
export class AgentSubagentView {
  public readonly id: string; // 子会话 ID 的字符串表示，用于前后端接口路由
  public readonly conversationId: ConversationId;
  public readonly start: AgentSubagentStartData;
  public live: Readonly<LiveState> = {}; // 子会话内存态流式进度
  private readonly records = new Map<number, EntryRecord>(); // 本子会话已观测条目，供日志回溯工具调用
  private readonly rows = new Map<string, SubRow>(); // 公开条目索引
  private readonly toolCalls = new Map<string, SubToolMeta>(); // `callId` 到待匹配工具元信息的映射
  private readonly activeToolTasks = new Map<number, SubActiveTool>(); // 进行中的 SDK 工具任务
  private readonly toolImages = new Map<string, readonly Readonly<ImageContent>[]>(); // 工具回执内联图片缓存
  private readonly changed = new Map<string, AgentEntry>(); // 本批尚未广播的增量条目
  private order: string[] = []; // 有序条目 ID 列表
  private liveId: string | undefined; // 当前流式助手条目的占位 ID
  private liveMessage: AssistantMessage | undefined; // 上次投影的流式消息引用，用于引用短路
  private replace = false; // 发生删除或非尾部重排时要求整批替换

  /** 以 `linguagacha.subagent.start` 元数据建立首条委派指令条目。 */
  public constructor(conversationId: ConversationId, start: AgentSubagentStartData) {
    this.conversationId = conversationId;
    this.id = String(conversationId);
    this.start = start;
    this.put(
      {
        kind: "user_message",
        id: `sub:${conversationId}:prompt`,
        delivery: "round",
        text: start.prompt,
        createdAt: start.createdAt,
        status: "success",
        endedAt: start.createdAt,
        averageTokensPerSecond: null,
      },
      0,
    );
    // 初始静态提示已包含在首次拉取里，清掉脏标记避免无意义广播。
    this.changed.clear();
    this.replace = false;
  }

  /** 按顺序物化全部公开条目，供按需快照与整批替换使用。 */
  public get entries(): AgentEntry[] {
    return this.order.map((id) => this.rows.get(id)!.entry);
  }

  /** 读取子代理内指定工具条目的图片，供详情弹窗图片标签页展示。 */
  public read_tool_image(entry_id: string, index: number): Readonly<ImageContent> | undefined {
    return this.toolImages.get(entry_id)?.[index];
  }

  /** 查询当前子会话中已公开工具的条目身份，供实时脚本输出按 `entryId` 索引。 */
  public tool_entry_id(callId: string): string | undefined {
    const id = this.toolCalls.get(callId)?.entry.id;
    return id !== undefined && this.rows.has(id) ? id : undefined;
  }

  /** 推导当前运行中的子工具身份与名称，供主时间线与实时输出聚合使用。 */
  public current_running_tool(): { entryId: string; toolName: string } | null {
    for (let index = this.order.length - 1; index >= 0; index--) {
      const entry = this.rows.get(this.order[index]!)?.entry;
      if (entry?.kind === "tool_call" && entry.status === "running") {
        return { entryId: entry.id, toolName: entry.toolName };
      }
    }
    return null;
  }

  /** 推导当前运行动态（正在执行的子工具名），供主对话工具块单行摘要展示。 */
  public current_activity(): string | null {
    return this.current_running_tool()?.toolName ?? null;
  }

  /** 批量导入历史记录并一次性排序，供 `GET /api/agent/subagent` 离线重建。 */
  public load_records(entries: readonly EntryRecord[]): void {
    const sorted = [...entries].sort((a, b) => a.id - b.id);
    for (const record of sorted) {
      this.records.set(record.id, record);
      this.read_record(record);
    }
    this.changed.clear();
    this.replace = false;
  }

  /** 消费归属本子会话的提交变化，并同步活跃工具与流式正文。 */
  public observe(publication: CommitPublication): SubActiveTool[] {
    const started: SubActiveTool[] = [];
    const pendingEntries: EntryRecord[] = [];
    for (const change of publication.changes) {
      if (change.type === "entry" && change.value.conversationId === this.conversationId) {
        this.records.set(change.value.id, change.value);
        pendingEntries.push(change.value);
      } else if (
        change.type === "task" &&
        change.value.conversationId === this.conversationId &&
        change.value.kind === ToolTask.definition.name
      ) {
        const { id, startedAt, state } = change.value;
        if (state.status === "terminal") {
          this.activeToolTasks.delete(id);
          continue;
        }
        if (startedAt === undefined || this.activeToolTasks.has(id)) continue;
        const input = change.value.input as ToolTaskInput;
        if (input.kind !== "model") continue;
        const task = { assistant: input.assistant, callId: input.callId, startedAt };
        this.activeToolTasks.set(id, task);
        started.push(task);
      }
    }
    pendingEntries.sort((a, b) => a.id - b.id);
    for (const record of pendingEntries) this.read_record(record);
    this.read_active_tools();
    return started;
  }

  /** 根据本子会话 `LiveDoc` 更新流式思考与正文。 */
  public refresh_live(stopping = false): void {
    const live = this.live;
    if (stopping && live.generation !== undefined) return;
    const message = live.generation?.message as AssistantMessage | undefined;
    const nextId =
      live.run && message
        ? subagent_assistant_entry_id(this.conversationId, live.run.taskId, 0)
        : undefined;
    if (this.liveId === nextId && this.liveMessage === message) return;
    this.liveMessage = message;
    const parts = message === undefined ? null : project_assistant_message_parts(message);
    if (
      this.liveId !== undefined &&
      (this.liveId !== nextId || parts === null) &&
      this.rows.get(this.liveId)?.order === SUBAGENT_UNCOMMITTED_ORDER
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
      SUBAGENT_UNCOMMITTED_ORDER,
    );
  }

  /** 提取尚未发布的条目增量供 SSE 推送；需整批重排时直接交付全量有序条目。 */
  public take_change(): AgentSubagentTimelineChange {
    const replace = this.replace;
    const entries = replace ? this.entries : [...this.changed.values()];
    this.replace = false;
    this.changed.clear();
    return { replace, entries };
  }

  /** 读取最后一条带可见正文的助手回复文本，作为返回主控的最终结论。 */
  public extract_final_text(): string {
    for (let index = this.order.length - 1; index >= 0; index--) {
      const entry = this.rows.get(this.order[index]!)?.entry;
      if (entry?.kind !== "assistant_message") continue;
      const text = entry.parts
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join("\n\n")
        .trim();
      if (text !== "") return text;
    }
    return "";
  }

  /** 取得给定历史条目记录（供日志回溯工具调用）。 */
  public read_record_by_id(id: EntryId): EntryRecord | undefined {
    return this.records.get(id);
  }

  /** 将已提交模型记录投影为助手正文、待匹配工具调用及工具回执条目。 */
  private read_record(record: EntryRecord): void {
    for (const message of record.model ?? []) {
      if (message.role === "assistant") {
        const id = subagent_assistant_entry_id(this.conversationId, record.byTaskId, record.id);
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
        } else {
          this.remove(id);
        }
        for (const [index, call] of read_agent_tool_calls(message).entries()) {
          this.toolCalls.set(call.id, {
            recordId: record.id,
            rank: index + 1,
            entry: {
              kind: "tool_call",
              id: subagent_tool_entry_id(this.conversationId, record.id, call.id),
              toolName: call.name,
              input: JsonTool.stringifyStrict(call.arguments),
            },
          });
        }
      } else if (message.role === "toolResult") {
        const call = this.toolCalls.get(message.toolCallId);
        if (call === undefined) continue;
        const images = message.content.filter(
          (part): part is ImageContent =>
            part.type === "image" &&
            part.data.length > 0 &&
            SUPPORTED_RASTER_IMAGE_MIMES.has(part.mimeType),
        );
        if (images.length > 0) this.toolImages.set(call.entry.id, images);
        const duration = message.durationMs;
        const timed = duration !== undefined && Number.isFinite(duration) && duration >= 0;
        this.put(
          {
            ...call.entry,
            status: read_agent_tool_result_status(record, message),
            createdAt: timed
              ? Math.max(0, Math.round(message.timestamp - duration))
              : message.timestamp,
            endedAt: timed ? message.timestamp : null,
            output: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
            imageCount: images.length,
          },
          call.recordId,
          call.rank,
        );
      }
    }
  }

  /** 补入已启动但尚未写入回执的运行中工具条目。 */
  private read_active_tools(): void {
    for (const task of this.activeToolTasks.values()) {
      const call = this.toolCalls.get(task.callId);
      if (call?.recordId !== task.assistant || this.rows.has(call.entry.id)) continue;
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

  /** 按稳定坐标插入或原位更新条目，仅在乱序插入或跨位移动时触发整批替换。 */
  private put(entry: AgentEntry, order: number, rank = 0): void {
    const row = { entry, order, rank };
    const previous = this.rows.get(entry.id);
    const moved = previous !== undefined && compare_row(previous, row) !== 0;
    if (previous !== undefined && !moved && isDeepStrictEqual(previous.entry, entry)) return;
    this.rows.set(entry.id, row);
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

  /** 按 `(order, rank)` 重新排列全部公开条目顺序。 */
  private sort_order(): void {
    this.order.sort((a, b) => compare_row(this.rows.get(a)!, this.rows.get(b)!));
  }

  /** 移除不再可见的草稿或空消息条目，并标记整批替换。 */
  private remove(id: string): void {
    if (!this.rows.delete(id)) return;
    this.changed.delete(id);
    this.order = this.order.filter((candidate) => candidate !== id);
    this.replace = true;
  }
}

/** 截断超长 UTF-8 正文，保证不会截断多字节字符。 */
export function truncate_utf8_text(
  text: string,
  max_bytes: number,
): {
  text: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(text, "utf8") <= max_bytes) return { text, truncated: false };
  const buffer = Buffer.from(text, "utf8");
  let end = max_bytes;
  // 回退至 UTF-8 字符起始边界（非 10xxxxxx 续字节）。
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

/** 子代理最终交付给主控模型的结构化回执。 */
export type AgentSubagentToolResult = JsonRecord & {
  status: "completed" | "failed" | "stopped" | "turn_limit";
  agent: AgentSubagentPersonaId;
  work_dir: string;
  result: string;
  result_file?: string;
  truncated?: boolean;
  error?: string;
};
