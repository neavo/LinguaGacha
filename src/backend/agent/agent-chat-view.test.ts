import type { JsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  EntryId,
  EntryRecord,
  LiveState,
  Seq,
  SubmissionId,
  SubmissionRecord,
  TaskId,
  TaskRecord,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";

import { AgentChatDoc } from "./agent-chat-data";
import { AgentChatView } from "./agent-chat-view";

const cid = (n = 1) => n as ConversationId;
const eid = (n: number) => n as EntryId;
const sid = (n: number) => n as SubmissionId;
const tid = (n: number) => n as TaskId<JsonValue>;

const entry = (id: number, message: Message, extra: Partial<EntryRecord> = {}): EntryRecord => ({
  id: eid(id),
  conversationId: cid(),
  kind: "test",
  model: [message],
  ...extra,
});

const sub = (id: number, requestId: string, entryId: number, answer = 6): SubmissionRecord => ({
  id: sid(id),
  conversationId: cid(),
  requestId,
  type: "input",
  status: "done",
  entry: eid(entryId),
  answer: eid(answer),
});

const comp_task = (
  state: TaskRecord<JsonValue, JsonValue, JsonValue>["state"],
): TaskRecord<JsonValue, JsonValue, JsonValue> =>
  ({
    id: tid(2),
    conversationId: cid(),
    kind: "pi.compaction",
    version: 1,
    input: { reason: "manual" },
    background: false,
    abortRequested: false,
    state,
  }) as TaskRecord<JsonValue, JsonValue, JsonValue>;

it("压缩任务投影：起始时间补入、回执结算、无切点隐藏、取消与失败诊断，恢复一致", () => {
  const base = AgentChatDoc.definition.initial(null);
  const timed = { ...base, compactionStartedAt: { 2: 100_000 } };
  const pending_sub = comp_task({
    status: "terminal",
    outcome: { status: "completed", result: { submissionId: 3 } },
  });
  const queued: SubmissionRecord = {
    id: sid(3),
    conversationId: cid(),
    type: "write",
    status: "queued",
  };
  const done: SubmissionRecord = { ...queued, status: "done", entry: eid(4) };

  const view = new AgentChatView();
  view.observe({
    seq: 1 as Seq,
    changes: [{ type: "task", value: comp_task({ status: "running", checkpoint: null }) }],
  });
  view.refresh(cid(), base);
  expect(view.entries).toEqual([]);
  view.refresh(cid(), timed);
  expect(view.entries[0]).toMatchObject({ status: "running", createdAt: 100_000 });

  view.observe({
    seq: 2 as Seq,
    changes: [
      { type: "task", value: pending_sub },
      { type: "submission", value: queued },
    ],
  });
  view.refresh(cid(), timed);
  expect(view.entries[0]?.status).toBe("running");

  view.observe({ seq: 3 as Seq, changes: [{ type: "submission", value: done }] });
  view.refresh(cid(), timed);
  expect(view.entries[0]).toMatchObject({ status: "success", createdAt: 100_000 });

  const restored = new AgentChatView();
  restored.compactions.set(pending_sub.id, pending_sub);
  restored.submissions.set(done.id, done);
  restored.refresh(cid(), timed);
  expect(restored.entries).toEqual(view.entries);

  for (const [task, state, expected] of [
    [comp_task({ status: "terminal", outcome: { status: "completed", result: {} } }), timed, []],
    [comp_task({ status: "terminal", outcome: { status: "aborted" } }), base, []],
    [
      comp_task({ status: "terminal", outcome: { status: "aborted" } }),
      timed,
      [{ status: "stopped", createdAt: 100_000 }],
    ],
    [
      comp_task({ status: "terminal", outcome: { status: "failed", error: { message: "err" } } }),
      base,
      [{ status: "error", createdAt: null }],
    ],
  ] as const) {
    const v = new AgentChatView();
    v.compactions.set(task.id, task);
    v.refresh(cid(), state);
    expect(v.entries).toMatchObject(expected);
  }
});

it("已提交历史投影乱序工具结算并隐藏 continue，流式重试与终帧提交仅发增量", () => {
  const state = AgentChatDoc.definition.initial(null);
  state.inputs = {
    input: { roundId: "round", message: { text: "查询" }, delivery: "round" },
    hidden: { roundId: "round", message: { text: "继续" }, delivery: "hidden" },
  };
  state.rounds.round = {
    status: "success",
    checkpoint: eid(0),
    endedAt: 10,
    averageTokensPerSecond: null,
  };

  const records: EntryRecord[] = [
    entry(1, { role: "user", content: "查询", timestamp: 1 }),
    entry(
      2,
      fauxAssistantMessage(
        [
          fauxText("准备"),
          fauxToolCall("q", { v: 1 }, { id: "c1" }),
          fauxToolCall("q", { v: 2 }, { id: "c2" }),
        ],
        { stopReason: "toolUse", timestamp: 2 },
      ),
    ),
    entry(3, {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "q",
      content: [{ type: "text", text: "旧" }],
      isError: false,
      timestamp: 4,
    }),
    entry(4, {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "q",
      content: [{ type: "text", text: "新" }],
      isError: false,
      timestamp: 9,
      durationMs: 2,
    }),
    entry(5, { role: "user", content: "继续", timestamp: 10 }),
    entry(6, fauxAssistantMessage("完成")),
  ];
  const view = new AgentChatView();
  for (const r of records.slice(0, 2)) view.records.set(r.id, r);
  view.submissions.set(1, sub(1, "input", 1));
  view.submissions.set(2, sub(2, "hidden", 5));
  view.refresh(cid(), state);
  view.take_change();
  view.observe({ seq: 1 as Seq, changes: [{ type: "entry", value: records[2]! }] });
  view.refresh(cid(), state);
  expect(view.take_change().replace).toBe(false);
  view.observe({
    seq: 2 as Seq,
    changes: records
      .slice(3)
      .reverse()
      .map((value) => ({ type: "entry", value })), // 同批变更不保证顺序。
  });
  view.refresh(cid(), state);
  expect(view.branch_records()).toEqual(records); // 上下文保留隐藏输入并按 SDK 身份排序。
  expect(view.entries).toMatchObject([
    { kind: "user_message", id: "round", text: "查询", endedAt: 10 },
    { kind: "assistant_message", parts: [{ kind: "text", text: "准备" }] },
    { kind: "tool_call", input: '{"v":1}', output: ["新"], createdAt: 7, endedAt: 9 },
    { kind: "tool_call", input: '{"v":2}', output: ["旧"], createdAt: 4, endedAt: null },
    { kind: "assistant_message", parts: [{ kind: "text", text: "完成" }] },
  ]);
  expect(view.take_change().replace).toBe(true);

  // 重试替换临时正文，停止时冻结，最终回执接替临时条目。
  const sv = new AgentChatView();
  const s2 = AgentChatDoc.definition.initial(null);
  s2.inputs.input = { roundId: "round", message: { text: "问题" }, delivery: "round" };
  s2.rounds.round = {
    status: "running",
    checkpoint: eid(0),
    endedAt: null,
    averageTokensPerSecond: null,
  };
  sv.conversations.set(cid(), { id: cid() });
  sv.submissions.set(1, {
    id: sid(1),
    conversationId: cid(),
    requestId: "input",
    type: "input",
    status: "placed",
    entry: eid(1),
  });
  sv.records.set(
    eid(1),
    entry(1, { role: "user", content: "问题", timestamp: 1 }, { kind: "pi.user" }),
  );
  sv.records.set(
    eid(2),
    entry(2, fauxAssistantMessage("历史", { timestamp: 2 }), { kind: "pi.assistant" }),
  );
  sv.refresh(cid(), s2);
  sv.take_change();
  const old_entry = sv.entries[1];
  const live: LiveState = {
    run: { taskId: tid(5000), turns: 0, inputs: [sid(1)] },
    generation: {
      attempt: 0,
      message: fauxAssistantMessage("开头", { timestamp: 2000 }) as NonNullable<
        NonNullable<LiveState["generation"]>["message"]
      >,
    },
  };
  sv.live = live;
  sv.refresh(cid(), s2);
  expect(sv.take_change()).toMatchObject({
    replace: false,
    entries: [{ id: "assistant:5000", status: "running" }],
  });
  sv.live = live;
  sv.refresh(cid(), s2);
  expect(sv.take_change().entries).toEqual([]);

  sv.live = {
    ...live,
    generation: {
      attempt: 1,
      message: { ...live.generation!.message!, content: [{ type: "text", text: "重试" }] },
    },
  };
  sv.refresh(cid(), s2);
  expect(sv.take_change().entries).toMatchObject([
    { id: "assistant:5000", parts: [{ text: "重试" }] },
  ]);
  sv.live = live;
  sv.refresh(cid(), s2, true);
  expect(sv.take_change().entries).toEqual([]);

  sv.live = {};
  sv.observe({
    seq: 4 as Seq,
    changes: [
      {
        type: "entry",
        value: entry(5002, fauxAssistantMessage("完整", { timestamp: 2000 }), {
          byTaskId: tid(5000),
          kind: "pi.assistant",
        }),
      },
    ],
  });
  sv.refresh(cid(), s2, true);
  expect(sv.take_change()).toMatchObject({
    replace: false,
    entries: [{ id: "assistant:5000", status: "success", parts: [{ text: "完整" }] }],
  });
  expect(sv.entries[1]).toBe(old_entry);
});

it("切换分支时只显示当前分支可见工具与合法回执图片", () => {
  const main_id = cid(1);
  const branch_id = cid(2);
  const state = AgentChatDoc.definition.initial(null);
  state.inputs = { input: { roundId: "round", message: { text: "绘图" }, delivery: "round" } };
  state.rounds.round = {
    status: "success",
    checkpoint: eid(0),
    endedAt: 30,
    averageTokensPerSecond: null,
  };
  const view = new AgentChatView();
  const pngA = Buffer.from("png-a").toString("base64");
  const webpB = Buffer.from("webp-b").toString("base64");
  const pending_task: TaskRecord<JsonValue, JsonValue, JsonValue> = {
    id: tid(4),
    conversationId: main_id,
    kind: "pi.tool",
    version: 4,
    input: { kind: "model", assistant: eid(2), callId: "call-1" },
    background: false,
    abortRequested: false,
    state: { status: "pending", checkpoint: { phase: "call" } },
  };
  view.observe({
    seq: 1 as Seq,
    changes: [
      { type: "conversation", value: { id: main_id } },
      {
        type: "conversation",
        value: { id: branch_id, parent: { conversationId: main_id, at: eid(1) } },
      },
      { type: "submission", value: sub(1, "input", 1, 3) },
      {
        type: "entry",
        value: entry(1, { role: "user", content: "绘图", timestamp: 5 }, { kind: "pi.user" }),
      },
      {
        type: "entry",
        value: entry(
          2,
          fauxAssistantMessage(
            [fauxToolCall("workspace_run", { script: "draw()" }, { id: "call-1" })],
            { stopReason: "toolUse", timestamp: 10 },
          ),
          { kind: "pi.assistant" },
        ),
      },
      { type: "task", value: pending_task },
    ],
  });
  view.refresh(main_id, state);
  expect(view.entries).toHaveLength(1);

  const running_task = {
    ...pending_task,
    startedAt: 14,
    state: { status: "running" as const, checkpoint: { phase: "call" } },
  };
  view.observe({ seq: 2 as Seq, changes: [{ type: "task", value: running_task }] });
  view.refresh(branch_id, state);
  expect(view.entries).toHaveLength(1);
  view.refresh(main_id, state);
  expect(view.entries[1]).toMatchObject({ status: "running", createdAt: 14, endedAt: null });

  view.observe({
    seq: 3 as Seq,
    changes: [
      {
        type: "entry",
        value: entry(
          3,
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "workspace_run",
            content: [
              { type: "text", text: "一" },
              { type: "image", data: pngA, mimeType: "image/png" },
              {
                type: "image",
                data: Buffer.from("<svg/>").toString("base64"),
                mimeType: "image/svg+xml",
              },
              { type: "image", data: "", mimeType: "image/webp" },
              { type: "image", data: webpB, mimeType: "image/webp" },
              { type: "text", text: "二" },
            ],
            isError: false,
            timestamp: 20,
            durationMs: 6,
          },
          { kind: "pi.toolResult" },
        ),
      },
      {
        type: "task",
        value: {
          id: tid(4),
          conversationId: main_id,
          kind: "pi.tool",
          version: 4,
          input: { kind: "model", assistant: eid(2), callId: "call-1" },
          background: false,
          abortRequested: false,
          startedAt: 14,
          state: { status: "terminal", outcome: { status: "completed", result: null } },
        },
      },
    ],
  });
  view.refresh(main_id, state);
  expect(view.entries[1]).toMatchObject({ imageCount: 2, status: "success", output: ["一", "二"] });
  expect(view.read_tool_image("tool:2:call-1", 0)).toEqual({
    type: "image",
    data: pngA,
    mimeType: "image/png",
  });
  expect(view.read_tool_image("tool:2:call-1", 1)).toEqual({
    type: "image",
    data: webpB,
    mimeType: "image/webp",
  });
  expect(view.read_tool_image("tool:2:call-1", 2)).toBeUndefined();
  view.refresh(branch_id, state);
  expect(view.read_tool_image("tool:2:call-1", 0)).toBeUndefined();
  view.refresh(main_id, state);
  expect(view.read_tool_image("tool:2:call-1", 0)?.data).toBe(pngA);
});
