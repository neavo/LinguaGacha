import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationId,
  EntryId,
  SubmissionId,
  SubmissionRecord,
  TaskId,
  TaskRecord,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";

import { read_agent_compaction_result } from "./agent-compaction";

const conversationId = 1 as ConversationId;

function task(
  outcome: Extract<
    TaskRecord<JsonValue, JsonValue, JsonValue>["state"],
    { status: "terminal" }
  >["outcome"],
): TaskRecord<JsonValue, JsonValue, JsonValue> {
  return {
    id: 2 as TaskId<JsonValue>,
    conversationId,
    kind: "pi.compaction",
    version: 1,
    input: { reason: "manual" },
    background: false,
    abortRequested: false,
    state: { status: "terminal", outcome },
  };
}

it("完成结果区分 skipped、直接写入 success 与异步回执结算状态", () => {
  expect(
    read_agent_compaction_result(task({ status: "completed", result: {} }), new Map()),
  ).toEqual({
    status: "skipped",
  });
  expect(
    read_agent_compaction_result(task({ status: "completed", result: { entryId: 3 } }), new Map()),
  ).toEqual({ status: "success" });

  const compaction = task({ status: "completed", result: { submissionId: 3 } });
  const queued: SubmissionRecord = {
    id: 3 as SubmissionId,
    conversationId,
    type: "write",
    status: "queued",
  };
  expect(read_agent_compaction_result(compaction, new Map())).toEqual({ status: "running" });
  expect(read_agent_compaction_result(compaction, new Map([[3, queued]]))).toEqual({
    status: "running",
  });
  expect(
    read_agent_compaction_result(
      compaction,
      new Map([[3, { ...queued, status: "done", entry: 4 as EntryId }]]),
    ),
  ).toEqual({ status: "success" });
  expect(
    read_agent_compaction_result(
      compaction,
      new Map([[3, { ...queued, status: "unanswered", reason: "stale" }]]),
    ),
  ).toMatchObject({
    status: "error",
    error: { task_id: 2, cause: { status: "unanswered", reason: "stale" } },
  });
});

it("failed、faulted、orphaned 与 aborted 终态分别保留原始上下文或映射为 stopped", () => {
  const detail = { reason: "fixture", operation: "summary" };
  for (const status of ["failed", "faulted"] as const) {
    expect(
      read_agent_compaction_result(
        task({ status, error: { message: "原始压缩故障", detail } }),
        new Map(),
      ),
    ).toMatchObject({
      status: "error",
      error: { task_id: 2, message: "原始压缩故障", cause: detail },
    });
  }
  expect(
    read_agent_compaction_result(task({ status: "orphaned", reason: "任务定义缺失" }), new Map()),
  ).toMatchObject({ status: "error", error: { task_id: 2, message: "任务定义缺失" } });
  expect(read_agent_compaction_result(task({ status: "aborted" }), new Map())).toEqual({
    status: "stopped",
  });
});
