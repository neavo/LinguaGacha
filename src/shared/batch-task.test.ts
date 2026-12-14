import { expect, it } from "vitest";
import {
  batch_task_metrics,
  empty_batch_task_list_snapshot,
  read_batch_task_list_snapshot,
} from "./batch-task";
import { create_batch_task_snapshot, empty_batch_task_progress } from "../domain/batch-task";

it("同类任务合计完成率、混合任务只合计在途请求，并按原始目标估算并行剩余时间与去重接入点", () => {
  const endpoint = {
    id: "shared",
    provider_name: "共用",
    model_id: "model",
    thinking_level: "LOW",
  } as const;
  const req1 = {
    ...create_batch_task_snapshot("r1", "request", "agent"),
    endpoint,
    request_in_flight_count: 2,
    progress: { ...empty_batch_task_progress("request", 10), start_time: 130, failed: 4 },
  };
  const req2 = {
    ...req1,
    run_id: "r2",
    progress: { ...empty_batch_task_progress("request", 30), succeeded: 6 },
  };
  const base = empty_batch_task_list_snapshot();
  expect(batch_task_metrics({ ...base, tasks: [req1, req2] }, 0)).toMatchObject({
    kind: "request",
    completion_percent: 25,
    request_in_flight_count: 4,
  });

  const translation = {
    ...create_batch_task_snapshot("t1", "translation", "standalone"),
    endpoint,
    progress: {
      ...empty_batch_task_progress("item", 100),
      start_time: 100,
      succeeded: 75,
      failed: 5,
    },
  };
  const req_running = {
    ...req1,
    progress: { ...empty_batch_task_progress("request", 10), start_time: 130, succeeded: 2 },
  };
  const activity = {
    id: "translation",
    start_time: 90,
    usage: { input_tokens: 800, reasoning_tokens: 50, output_tokens: 150 },
  };
  expect(
    batch_task_metrics({ ...base, activity, tasks: [translation, req_running] }, 150),
  ).toMatchObject({
    kind: "mixed",
    completion_percent: null,
    request_in_flight_count: 2,
    endpoints: [endpoint],
    elapsed_seconds: 60,
    remaining_seconds: 80,
    average_speed: 200 / 60,
    usage: activity.usage,
  });
  expect(
    batch_task_metrics({ ...base, tasks: [{ ...req1, progress: null }] }, 0).completion_percent,
  ).toBeNull();
});

it("JSON 传输后完整读取工程汇总，拒绝非数值进度", () => {
  const snapshot = {
    ...empty_batch_task_list_snapshot(),
    revision: 1,
    project_path: "project.lg",
    activity: {
      id: "r",
      start_time: 1,
      usage: { input_tokens: 8, reasoning_tokens: 4, output_tokens: 20 },
    },
    tasks: [
      {
        ...create_batch_task_snapshot("r", "request", "agent"),
        endpoint: { id: "p", provider_name: "测试", model_id: "m", thinking_level: "LOW" },
        progress: empty_batch_task_progress("request", 1),
      },
    ],
  };
  expect(
    read_batch_task_list_snapshot(JSON.parse(JSON.stringify({ batch_tasks: snapshot }))),
  ).toEqual(snapshot);
  expect(() =>
    read_batch_task_list_snapshot({
      batch_tasks: {
        ...snapshot,
        tasks: [
          { ...snapshot.tasks[0]!, progress: { ...snapshot.tasks[0]!.progress, succeeded: "2" } },
        ],
      },
    }),
  ).toThrow();
});
