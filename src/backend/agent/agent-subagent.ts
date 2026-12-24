import {
  ToolTask,
  type CommitPublication,
  type ConversationId,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { is_json_record, type JsonRecord } from "../../domain/json";
import { is_model_thinking_level } from "../../domain/model";
import type {
  AgentChatModelBinding,
  AgentContextSnapshot,
  AgentEntryStatus,
} from "../../shared/agent";
import {
  AGENT_SUBAGENT_PERSONA_IDS,
  type AgentSubagentPersonaId,
} from "../../shared/agent-subagent";
import { read_agent_chat_context } from "./agent-chat-context";
import { AgentTimeline, type StartedToolTask } from "./agent-timeline";

export const AGENT_SUBAGENT_START_ENTRY_KIND = "linguagacha.subagent.start"; // 子会话首条持久化条目类型，用于重启与分叉重建关联
export const AGENT_SUBAGENT_END_ENTRY_KIND = "linguagacha.subagent.end"; // 子会话结束时落盘的终态与均速条目，不修改主会话 AgentChatDoc
export const AGENT_SUBAGENT_MAX_TURNS = 30; // 宿主硬上限，防止子代理在隔离会话内死循环
export const AGENT_SUBAGENT_RESULT_MAX_BYTES = 16 * 1024; // 超过阈值时截断并将完整正文落盘至专属目录

/** 随子会话首条条目持久化，替代主会话双写，支撑重启与分叉重建。 */
export type AgentSubagentStartData = Readonly<{
  persona: AgentSubagentPersonaId;
  workDir: string;
  toolCallId: string;
  batchIndex: number; // 批内输入下标，决定主时间线的展示顺序
  assistantEntryId: EntryId;
  prompt: string;
  createdAt: number;
  model: AgentChatModelBinding | null;
}>;

/** 随子会话结算落盘的终态事实，供离线回看准确展示状态、耗时与生成均速。 */
export type AgentSubagentEndData = Readonly<{
  status: Exclude<AgentEntryStatus, "running">;
  endedAt: number;
  averageTokensPerSecond: number | null;
}>;

/** 恢复子会话委派信息，父工具由助手记录和调用身份共同定位。 */
export function read_agent_subagent_start(
  entry: EntryRecord | undefined,
): AgentSubagentStartData | undefined {
  if (entry?.kind !== AGENT_SUBAGENT_START_ENTRY_KIND || !is_json_record(entry.data)) {
    return undefined;
  }
  const { persona, workDir, toolCallId, batchIndex, assistantEntryId, prompt, createdAt, model } =
    entry.data;
  const role = AGENT_SUBAGENT_PERSONA_IDS.find((id) => id === persona);
  if (
    role === undefined ||
    typeof workDir !== "string" ||
    workDir === "" ||
    typeof toolCallId !== "string" ||
    toolCallId === "" ||
    typeof batchIndex !== "number" ||
    !Number.isInteger(batchIndex) ||
    batchIndex < 0 ||
    typeof assistantEntryId !== "number" ||
    typeof prompt !== "string" ||
    typeof createdAt !== "number"
  ) {
    return undefined;
  }
  return {
    persona: role,
    workDir,
    toolCallId,
    batchIndex,
    assistantEntryId: assistantEntryId as EntryId,
    prompt,
    createdAt,
    model:
      is_json_record(model) &&
      typeof model.id === "string" &&
      model.id !== "" &&
      is_model_thinking_level(model.thinkingLevel)
        ? { id: model.id, thinkingLevel: model.thinkingLevel }
        : null,
  };
}

/** 缺少有效终态的子会话在离线恢复时按中断处理。 */
export function read_agent_subagent_end(
  entry: EntryRecord | undefined,
): AgentSubagentEndData | undefined {
  if (entry?.kind !== AGENT_SUBAGENT_END_ENTRY_KIND || !is_json_record(entry.data)) {
    return undefined;
  }
  const { status, endedAt, averageTokensPerSecond } = entry.data;
  if (
    (status !== "success" && status !== "error" && status !== "stopped") ||
    typeof endedAt !== "number" ||
    !Number.isFinite(endedAt)
  ) {
    return undefined;
  }
  return {
    status,
    endedAt,
    averageTokensPerSecond:
      typeof averageTokensPerSecond === "number" && Number.isFinite(averageTokensPerSecond)
        ? averageTokensPerSecond
        : null,
  };
}

/** 构造子代理唯一委派轮次的条目身份，供后端测速与时间线投影共用。 */
export function subagent_round_entry_id(subagent_id: string): string {
  return `sub:${subagent_id}:prompt`;
}

/** 批次大小由工具入口校验，同批派发从角色池随机抽取且不重复。 */
export function pick_subagent_personas(count: number): AgentSubagentPersonaId[] {
  const pool = [...AGENT_SUBAGENT_PERSONA_IDS];
  return Array.from(
    { length: count },
    () => pool.splice(Math.floor(Math.random() * pool.length), 1)[0]!,
  );
}

/** 子会话只有一个委派轮次，实时与历史视图共用主对话的消息投影。 */
export class AgentSubagentView extends AgentTimeline {
  public readonly id: string; // 用于前端路由和测速事件
  public readonly records = new Map<EntryId, EntryRecord>(); // 按提交顺序保存，供上下文计量和日志回查
  private cachedContext: AgentContextSnapshot | undefined; // 流式正文变化时复用最近一次提交的计量结果

  /** 委派内容在首次快照中交付，增量只发布其后的变化。 */
  public constructor(
    public readonly conversationId: ConversationId,
    public readonly start: AgentSubagentStartData,
  ) {
    super(`sub:${conversationId}:`);
    this.id = String(conversationId);
    this.update_round();
    this.take_change();
  }

  /** 子会话沿用主对话计量规则，但不提供手动压缩。 */
  public get context(): AgentContextSnapshot {
    if (this.cachedContext === undefined) {
      const { tokens } = read_agent_chat_context([...this.records.values()]);
      this.cachedContext = { tokens, compactable: false };
    }
    return this.cachedContext;
  }

  /** 终态补齐首条委派的耗时与均速，保留实时测速使用的条目身份。 */
  public update_round(end?: AgentSubagentEndData): void {
    this.put(
      {
        kind: "user_message",
        id: subagent_round_entry_id(this.id),
        delivery: "round",
        text: this.start.prompt,
        createdAt: this.start.createdAt,
        status: end?.status ?? "running",
        endedAt: end?.endedAt ?? null,
        averageTokensPerSecond: end?.averageTokensPerSecond ?? null,
      },
      0,
    );
  }

  /** 推导当前运行中的子工具身份与名称，供主时间线与实时输出聚合使用。 */
  public current_running_tool(): { entryId: string; toolName: string } | null {
    for (let index = this.order.length - 1; index >= 0; index--) {
      const entry = this.rows.get(this.order[index]!)!.entry;
      if (entry.kind === "tool_call" && entry.status === "running") {
        return { entryId: entry.id, toolName: entry.toolName };
      }
    }
    return null;
  }

  /** 存储按身份升序交付历史。异常中断时以最后一条模型消息估算停止时间。 */
  public load_records(entries: readonly EntryRecord[]): void {
    this.rebuild(() => {
      let end: AgentSubagentEndData | undefined;
      let lastTimestamp = this.start.createdAt;
      for (const record of entries) {
        end = read_agent_subagent_end(record) ?? end;
        lastTimestamp = record.model?.at(-1)?.timestamp ?? lastTimestamp;
        this.read_record(record);
      }
      this.update_round(
        end ?? { status: "stopped", endedAt: lastTimestamp, averageTokensPerSecond: null },
      );
    });
  }

  /** 同一提交中的记录可能乱序，先按身份补齐消息，再公开已启动的工具。 */
  public observe(publication: CommitPublication): StartedToolTask[] {
    const started: StartedToolTask[] = [];
    const pending: EntryRecord[] = [];
    for (const change of publication.changes) {
      if (change.type !== "entry" && change.type !== "task") continue;
      if (change.value.conversationId !== this.conversationId) continue;
      if (change.type === "entry") {
        pending.push(change.value);
      } else if (change.value.kind === ToolTask.definition.name) {
        const task = this.observe_tool(change.value);
        if (task !== undefined) started.push(task);
      }
    }
    for (const record of pending.sort((a, b) => a.id - b.id)) {
      this.read_record(record);
    }
    this.read_active_tools();
    return started;
  }

  /** 只在上下文贡献变化时重新计量，委派和结算记录单独处理。 */
  private read_record(record: EntryRecord): void {
    if (!record.model && !record.edits && record.head === undefined) return;
    this.records.set(record.id, record);
    this.read_messages(record);
    this.cachedContext = undefined;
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
}

/** 只保留完整的 UTF-8 字符，避免截断处出现替换字符。 */
export function truncate_utf8_text(
  text: string,
  max_bytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= max_bytes) return { text, truncated: false };
  const prefix = Buffer.alloc(max_bytes);
  const written = prefix.write(text); // Node 写入时跳过装不下的末尾字符
  return { text: prefix.toString("utf8", 0, written), truncated: true };
}

/** 单只子代理最终交付给主控模型的结构化回执。 */
export type AgentSubagentToolResult = JsonRecord & {
  status: "completed" | "failed" | "stopped" | "turn_limit";
  agent: AgentSubagentPersonaId;
  work_dir: string;
  result: string;
  result_file?: string;
  truncated?: boolean;
  error?: string;
};
