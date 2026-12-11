import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDocFamily,
  Harness,
  MemoryStorage,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type SubmissionId,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";

import {
  AGENT_INPUT_ENTRY_KIND,
  AgentChatDoc,
  read_agent_input,
  type AgentChatData,
  type AgentInputRecord,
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

it("新条目优先并裁剪空白，旧纯附件读为空正文，损坏元数据拒绝回退", () => {
  const state = AgentChatDoc.definition.initial(null);
  const legacy = { ...input, message: { text: "旧输入" } };
  state.inputs.old = legacy;
  expect(read_agent_input(entry, submission, state)).toEqual({
    ...input,
    message: { text: "原始输入" },
  });
  expect(read_agent_input({ ...entry, kind: "pi.user" }, submission, state)).toEqual(legacy);
  expect(read_agent_input(undefined, undefined, state)).toBeUndefined();

  // 旧版纯附件输入投影为空正文。
  const attach_only = { ...input, message: { text: "", attachments: [{ kind: "file" }] } };
  state.inputs.old = attach_only;
  const projected = { ...input, message: { text: "" } };
  expect(read_agent_input({ ...entry, data: attach_only }, submission, state)).toEqual(projected);
  expect(read_agent_input({ ...entry, kind: "pi.user" }, submission, state)).toEqual(projected);

  for (const data of [
    null,
    [],
    { ...input, roundId: "" },
    { ...input, delivery: "unknown" },
    { ...input, message: { text: 42 } },
  ]) {
    expect(() => read_agent_input({ ...entry, data }, submission, state)).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  }
});

it("旧版产品文档读取时保留对话事实，补齐缺失索引并清理废弃字段", async () => {
  type LegacyData = Omit<AgentChatData, "compactionStartedAt" | "model"> & {
    seeded?: boolean;
    compactionStartedAt?: Record<string, number>;
  };
  const legacy = (version: 1 | 2 | 3) =>
    defineDocFamily<LegacyData, null>({
      kind: AgentChatDoc.definition.kind,
      version,
      scope: "session",
      checkpointWhen: () => false,
      family: true,
      initial: () => {
        const {
          compactionStartedAt,
          model: _model,
          ...rest
        } = AgentChatDoc.definition.initial(null);
        if (version === 1) return { ...rest, seeded: false };
        if (version === 2) return { ...rest, compactionStartedAt, seeded: false };
        return { ...rest, compactionStartedAt };
      },
    });
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    await harness.commit(async (tx) => {
      const v1 = await tx.doc(legacy(1), "m1", null);
      v1.seeded = true;
      v1.doing = "保留 v1";
      const v2 = await tx.doc(legacy(2), "m2", null);
      v2.seeded = true;
      v2.doing = "保留 v2";
      v2.compactionStartedAt!["7"] = 1234;
      const v3 = await tx.doc(legacy(3), "m3", null);
      v3.doing = "保留 v3";
      v3.compactionStartedAt!["9"] = 5678;
    }, BACKGROUND_CONTEXT);
    const m1 = await harness.snapshot(AgentChatDoc, "m1", BACKGROUND_CONTEXT);
    expect(m1).toMatchObject({ doing: "保留 v1", compactionStartedAt: {}, model: null });
    expect("seeded" in m1!).toBe(false);
    const m2 = await harness.snapshot(AgentChatDoc, "m2", BACKGROUND_CONTEXT);
    expect(m2).toMatchObject({ doing: "保留 v2", compactionStartedAt: { "7": 1234 }, model: null });
    expect("seeded" in m2!).toBe(false);
    const m3 = await harness.snapshot(AgentChatDoc, "m3", BACKGROUND_CONTEXT);
    expect(m3).toMatchObject({ doing: "保留 v3", compactionStartedAt: { "9": 5678 }, model: null });
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});
