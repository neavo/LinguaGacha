import { empty_batch_task_list_snapshot } from "@shared/batch-task";
import { expect, it, vi } from "vitest";
import { create_batch_task_snapshot, empty_batch_task_progress } from "@domain/batch-task";
import {
  createBatchTaskSnapshotStore,
  TASK_WAVEFORM_SAMPLE_INTERVAL_MS,
} from "./batch-task-snapshot-store";

it("任务镜像隔离输入，拒绝旧修订，并按订阅生命周期通知", () => {
  const store = createBatchTaskSnapshotStore();
  const listener = vi.fn();
  const unsubscribe = store.subscribe(listener);
  const progress = { ...empty_batch_task_progress("request", 2) };
  const first = {
    ...empty_batch_task_list_snapshot(),
    project_path: "project.lg",
    revision: 1,
    tasks: [{ ...create_batch_task_snapshot("first", "request", "agent"), progress }],
  };
  store.applySnapshot(first);
  progress.succeeded = 2;
  expect(store.getSnapshot().tasks[0]?.progress?.succeeded).toBe(0);
  const next = {
    ...first,
    revision: 3,
    tasks: [create_batch_task_snapshot("next", "translation", "standalone")],
  };
  store.applySnapshot(next);
  const current = store.getSnapshot();
  store.applySnapshot({ ...first, revision: 2 });
  expect(store.getSnapshot()).toBe(current);
  expect(listener).toHaveBeenCalledTimes(2);
  unsubscribe();
  store.applySnapshot({ ...next, revision: 4 });
  expect(listener).toHaveBeenCalledTimes(2);
});

it("重连只交接本会话见过的独立翻译，重复快照和迟到回包最多消费一次", () => {
  const store = createBatchTaskSnapshotStore();
  const base = { ...empty_batch_task_list_snapshot(), project_path: "project.lg" };
  const receipt = {
    run_id: "translate",
    operation: "translate",
    status: "done",
    failed: 0,
  } as const;
  const finished = { ...base, revision: 5, last_translation: receipt };
  store.applySnapshot(finished);
  expect(store.takeTranslationCompletion()).toBeNull();

  const accepted = {
    ...base,
    revision: 4,
    tasks: [create_batch_task_snapshot("translate", "translation", "standalone")],
  };
  store.applySnapshot(accepted, "translate");
  expect(store.takeTranslationCompletion()).toEqual(receipt);
  store.applySnapshot(finished);
  store.applySnapshot(accepted, "translate");
  expect(store.takeTranslationCompletion()).toBeNull();

  store.applySnapshot({
    ...base,
    revision: 6,
    tasks: [create_batch_task_snapshot("next", "translation", "standalone")],
  });
  store.applySnapshot({ ...base, revision: 8, last_translation: { ...receipt, run_id: "next" } });
  expect(store.takeTranslationCompletion()).toMatchObject({ run_id: "next" });
});

it("采样只刷新实时订阅，活动结束或工程关闭后不再采样", () => {
  vi.useFakeTimers({ now: 10_000 });
  const store = createBatchTaskSnapshotStore();
  const idle = { ...empty_batch_task_list_snapshot(), project_path: "project.lg" };
  const active = {
    ...idle,
    revision: 1,
    tasks: [create_batch_task_snapshot("req", "request", "agent")],
    activity: {
      id: "req",
      start_time: 5,
      usage: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 100 },
    },
  };
  try {
    store.applySnapshot(active);
    expect(store.getSample().now_seconds).toBe(10); // 接回运行中的活动，首帧就有真实耗时。
    vi.advanceTimersByTime(100);
    store.applySnapshot({ ...active, revision: 2 });
    expect(store.getSample().now_seconds).toBe(10.1); // 同一活动的回包立即刷新耗时。
    const listener = vi.fn();
    store.subscribe(listener);
    vi.advanceTimersByTime(TASK_WAVEFORM_SAMPLE_INTERVAL_MS - 100);
    expect(store.getSample().waveform_history).toHaveLength(2); // 回包不能插点或推迟采样。
    expect(listener).not.toHaveBeenCalled();

    store.applySnapshot({ ...idle, revision: 3 });
    expect(vi.getTimerCount()).toBe(0);
    store.applySnapshot({ ...active, revision: 4 });
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);

    // 关闭前发出的补读请求可能在释放后返回另一个活动。
    store.applySnapshot({ ...active, revision: 5, activity: { ...active.activity, id: "next" } });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
