import type { JsonRecord } from "../domain/json";
import type { AgentEntry, AgentEntryStatus } from "./agent";

export const AGENT_SUBAGENT_PERSONA_IDS = ["yuzu", "serena", "rin", "ruri"] as const; // 固定四位角色池，同时决定最大并发槽数
export type AgentSubagentPersonaId = (typeof AGENT_SUBAGENT_PERSONA_IDS)[number];
export const AGENT_SUBAGENT_MAX_CONCURRENCY = AGENT_SUBAGENT_PERSONA_IDS.length; // 单对话最大并发子代理数（与主控共 5 个）

const PERSONA_SET: ReadonlySet<string> = new Set(AGENT_SUBAGENT_PERSONA_IDS); // O(1) 校验持久化与外部输入的角色身份

/** 校验持久化或跨层载荷中的角色身份。 */
export function is_agent_subagent_persona_id(value: unknown): value is AgentSubagentPersonaId {
  return typeof value === "string" && PERSONA_SET.has(value);
}

/** 主对话工具条目关联的子代理稳定元信息，供历史回看直接定位。 */
export type AgentToolSubagentMeta = JsonRecord & {
  id: string; // 子会话 ID 的字符串形式
  persona: AgentSubagentPersonaId;
  workDir: string; // 工作区相对路径
};

/** 公开在主快照中的轻量摘要，仅承载当前活动分支最新批次的 0–4 位子代理。 */
export type AgentSubagentSummary = JsonRecord & {
  id: string;
  toolEntryId: string; // 对应主时间线上的 `subagent` 工具条目 ID
  persona: AgentSubagentPersonaId;
  workDir: string;
  status: AgentEntryStatus;
  createdAt: number;
  endedAt: number | null;
  activity: string | null; // 运行中的简短动态（子工具名或最新脚本尾行）
};

/** 按需拉取的单个子代理完整只读时间线快照。 */
export type AgentSubagentSnapshot = JsonRecord & {
  chatId: string;
  subagent: AgentSubagentSummary;
  entries: AgentEntry[];
};
