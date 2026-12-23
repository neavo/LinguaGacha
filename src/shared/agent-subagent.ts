import type { JsonRecord } from "../domain/json";
import type {
  AgentChatModelBinding,
  AgentContextSnapshot,
  AgentEntry,
  AgentEntryStatus,
  AgentTokenSpeedSnapshot,
  AgentUsageSnapshot,
} from "./agent";

export const AGENT_SUBAGENT_PERSONA_IDS = ["yuzu", "serena", "rin", "ruri"] as const; // 固定四位角色池，同时决定最大并发槽数
export type AgentSubagentPersonaId = (typeof AGENT_SUBAGENT_PERSONA_IDS)[number];
export const AGENT_SUBAGENT_MAX_CONCURRENCY = AGENT_SUBAGENT_PERSONA_IDS.length; // 单工程最大并发子代理数（与主控共 5 个）

const PERSONA_SET: ReadonlySet<string> = new Set(AGENT_SUBAGENT_PERSONA_IDS); // O(1) 校验持久化与外部输入的角色身份

/** 校验持久化或跨层载荷中的角色身份。 */
export function is_agent_subagent_persona_id(value: unknown): value is AgentSubagentPersonaId {
  return typeof value === "string" && PERSONA_SET.has(value);
}

/** 主对话工具条目与工作区选中态共用的子代理身份，供历史回看直达与组头展示。 */
export type AgentSubagentIdentity = JsonRecord & {
  id: string; // 子会话 ID 的字符串形式
  persona: AgentSubagentPersonaId; // 分配到的角色槽位身份
};

/** 主快照按 `AGENT_SUBAGENT_PERSONA_IDS` 排列摘要，每个角色只列当前分支最近启动的子会话。 */
export type AgentSubagentSummary = AgentSubagentIdentity & {
  status: AgentEntryStatus; // 对齐主时间线工具条目终态
  createdAt: number; // 子代理启动时间戳
  endedAt: number | null; // 实测结束时间戳，运行中或缺少实测耗时时为 null
  activity: string | null; // 运行中的简短动态（子工具名或最新脚本尾行）
};

/** 单个子代理运行期可独立刷新的指标切片，定向派发给已打开的只读视图。 */
export type AgentSubagentMetrics = JsonRecord & {
  context: AgentContextSnapshot; // 子代理自身的上下文窗口占用
  usage: AgentUsageSnapshot; // 子代理自身的累计模型消耗
  tokenSpeed: AgentTokenSpeedSnapshot; // 运行中实时生成速度，终态为 null
};

/** 按需拉取的单个子代理完整只读时间线与指标快照。 */
export type AgentSubagentSnapshot = AgentSubagentMetrics & {
  chatId: string; // 所属主对话身份，校验跨会话一致性
  model: AgentChatModelBinding | null; // 启动子代理时生效的模型与思考等级绑定
  entries: AgentEntry[]; // 按顺序投影的完整只读条目列表
};
