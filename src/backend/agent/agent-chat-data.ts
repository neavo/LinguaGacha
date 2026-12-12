import {
  defineDocFamily,
  type EntryId,
  type ConversationId,
  type EntryRecord,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { is_json_record, type JsonRecord } from "../../domain/json";
import type {
  AgentChatModelBinding,
  AgentEntryStatus,
  AgentInputCommandKind,
  AgentInputCommandStatus,
  AgentMessageInput,
} from "../../shared/agent";
import type { AgentInputQueueState } from "./agent-input-queue";
import { AppError } from "../../shared/error";

export const AGENT_INPUT_ENTRY_KIND = "linguagacha.input";

/** 新条目拥有输入事实，旧历史只通过原提交回执关联兼容资料。 */
export function read_agent_input(
  entry: EntryRecord | undefined,
  submission: SubmissionRecord | undefined,
  state: Readonly<AgentChatData>,
): AgentInputRecord | undefined {
  const is_input_entry = entry?.kind === AGENT_INPUT_ENTRY_KIND;
  const request_id = submission?.requestId;
  const data = is_input_entry
    ? entry.data
    : request_id === undefined
      ? undefined
      : state.inputs[request_id];
  if (data === undefined && !is_input_entry) return undefined;
  if (!is_json_record(data)) throw new AppError("file.invalid_structure");
  const { roundId, message, delivery } = data;
  if (
    typeof roundId !== "string" ||
    roundId === "" ||
    (delivery !== "round" && delivery !== "steer" && delivery !== "hidden") ||
    !is_json_record(message) ||
    typeof message["text"] !== "string"
  )
    throw new AppError("file.invalid_structure");
  // 旧记录可能只含附件。保留历史身份与空正文，并忽略旧字段。
  return { roundId, delivery, message: { text: message["text"].trim() } };
}

/** 产品输入关联 SDK 提交，隐藏继续输入仍属于原轮次。 */
export type AgentInputRecord = {
  roundId: string;
  message: AgentMessageInput;
  delivery: "round" | "steer" | "hidden";
};
/** 一轮用户意图可跨多次 SDK 生成，统一保存终态与修订切点。 */
export type AgentRoundRecord = {
  status: AgentEntryStatus;
  checkpoint: EntryId;
  endedAt: number | null;
  averageTokensPerSecond: number | null;
};

/** 产品命令记录受理事实，SDK submission 持有执行终态；保留历史 `cancelled` 类型以兼容旧工程文件。 */
export type AgentInputCommandRecord = {
  kind: AgentInputCommandKind;
  request: JsonRecord;
  status: AgentInputCommandStatus | "cancelled";
};

/** 产品事实跨分叉保留，输入关联按不可变身份筛选。 */
export type AgentChatData = {
  activeConversationId: ConversationId | null; // 与 SDK 分叉在同一事务中更新
  model: AgentChatModelBinding | null; // 产生对话记录后锁定主控模型与思考等级；null 表示跟随全局默认
  commands: Record<string, AgentInputCommandRecord>; // 命令回包丢失后仍可查询受理事实
  queue: AgentInputQueueState;
  doing: string | null;
  inputs: Record<string, AgentInputRecord>;
  rounds: Record<string, AgentRoundRecord>;
  compactionStartedAt: Record<string, number>; // SDK 任务创建包含切点选择，产品仅在确认摘要范围后保存公开起点。
};

/** 产品事实按 `chatId` 保存，SDK 历史分叉共享队列和命令受理记录。 */
export const AgentChatDoc = defineDocFamily<AgentChatData, null>({
  kind: "linguagacha.chat",
  version: 4,
  scope: "session",
  checkpointWhen: () => false,
  family: true,
  initial: () => ({
    activeConversationId: null,
    model: null,
    commands: {},
    queue: { items: [], paused: false },
    doing: null,
    inputs: {},
    rounds: {},
    compactionStartedAt: {},
  }),
  migrate: (value, fromVersion) => {
    if (fromVersion !== 1 && fromVersion !== 2 && fromVersion !== 3)
      throw new AppError("file.invalid_structure");
    // 旧版 v1 缺少压缩起始时间索引，v1/v2 包含已废弃的 `seeded` 字段，v1..v3 缺少对话级模型绑定。
    const { seeded: _seeded, ...rest } = value as Record<string, unknown>;
    return {
      ...rest,
      ...(fromVersion === 1 ? { compactionStartedAt: {} } : {}),
      model: null,
    } as AgentChatData;
  },
});
