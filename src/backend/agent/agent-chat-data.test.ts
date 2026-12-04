import { expect, it } from "vitest";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineDocFamily,
  type EntryRecord,
  type EntryId,
  type ConversationId,
  type SubmissionId,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AGENT_INPUT_ENTRY_KIND,
  AgentChatDoc,
  read_agent_input,
  type AgentInputRecord,
  type AgentChatData,
} from "./agent-chat-data";

const input: AgentInputRecord = {
  roundId: "round",
  message: { text: " 原始输入 " },
  delivery: "round",
};
const entry = {
  id: 2 as EntryId,
  conversationId: 1 as ConversationId,
  kind: AGENT_INPUT_ENTRY_KIND,
  data: input,
} satisfies EntryRecord;
const submission = {
  id: 3 as SubmissionId,
  conversationId: 1 as ConversationId,
  type: "input",
  requestId: "old",
  status: "done",
  entry: 2 as EntryId,
  answer: 4 as EntryId,
} satisfies SubmissionRecord;

it("新条目优先于旧关联且裁剪外缘，旧条目只按回执读取", () => {
  const state = AgentChatDoc.definition.initial(null);
  const legacy = { ...input, message: { text: "旧输入" } };
  state.inputs.old = legacy;
  expect(read_agent_input(entry, submission, state)).toEqual({
    ...input,
    message: { text: "原始输入" },
  });
  expect(read_agent_input(entry, undefined, state)?.message.text).toBe("原始输入");
  expect(read_agent_input({ ...entry, kind: "pi.user" }, submission, state)).toEqual(legacy);
  expect(read_agent_input(undefined, undefined, state)).toBeUndefined();
});

it.each([
  null,
  [],
  { ...input, roundId: "" },
  { ...input, delivery: "unknown" },
  { ...input, message: { text: 42 } },
])("损坏的新输入元数据不能回退到旧资料：%j", (data) => {
  const state = AgentChatDoc.definition.initial(null);
  state.inputs.old = input;
  expect(() => read_agent_input({ ...entry, data }, submission, state)).toThrow(
    expect.objectContaining({ code: "file.invalid_structure" }),
  );
});

it("旧版产品文档读取时保留对话事实，补齐缺失索引并清理废弃字段", async () => {
  type LegacyData = Omit<AgentChatData, "compactionStartedAt"> & {
    seeded: boolean;
    compactionStartedAt?: Record<string, number>;
  };
  const legacy = (version: 1 | 2) =>
    defineDocFamily<LegacyData, null>({
      kind: AgentChatDoc.definition.kind,
      version,
      scope: "session",
      checkpointWhen: () => false,
      family: true,
      initial: () => {
        const { compactionStartedAt, ...rest } = AgentChatDoc.definition.initial(null);
        return version === 1
          ? { ...rest, seeded: false }
          : { ...rest, compactionStartedAt, seeded: false };
      },
    });
  // 文档版本转换由真实 `Harness` 执行，磁盘重开由 `AgentChat` 的持久化测试覆盖。
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    await harness.commit(async (tx) => {
      const v1 = await tx.doc(legacy(1), "migration-v1", null);
      v1.seeded = true;
      v1.doing = "保留 v1 任务";
      const v2 = await tx.doc(legacy(2), "migration-v2", null);
      v2.seeded = true;
      v2.doing = "保留 v2 任务";
      v2.compactionStartedAt!["7"] = 1234;
    }, BACKGROUND_CONTEXT);
    const migrated_v1 = await harness.snapshot(AgentChatDoc, "migration-v1", BACKGROUND_CONTEXT);
    expect(migrated_v1).toMatchObject({ doing: "保留 v1 任务", compactionStartedAt: {} });
    expect("seeded" in migrated_v1!).toBe(false);

    const migrated_v2 = await harness.snapshot(AgentChatDoc, "migration-v2", BACKGROUND_CONTEXT);
    expect(migrated_v2).toMatchObject({
      doing: "保留 v2 任务",
      compactionStartedAt: { "7": 1234 },
    });
    expect("seeded" in migrated_v2!).toBe(false);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

it("旧版纯附件输入读取为空正文，无需迁移 SDK 历史", () => {
  const state = AgentChatDoc.definition.initial(null);
  const legacy = { ...input, message: { text: "", attachments: [{ kind: "file" }] } };
  state.inputs.old = legacy;
  const projected = { ...input, message: { text: "" } };
  expect(read_agent_input({ ...entry, data: legacy }, submission, state)).toEqual(projected);
  expect(read_agent_input({ ...entry, kind: "pi.user" }, submission, state)).toEqual(projected);
});
