import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  create_batch_task_snapshot,
  type BatchTaskListSnapshot,
  type BatchTaskSnapshot,
} from "@domain/batch-task";
import { empty_batch_task_list_snapshot, read_batch_task_list_snapshot } from "@shared/batch-task";
import { create_text_resolver } from "@shared/i18n";
import {
  createBatchTaskSnapshotStore,
  TASK_WAVEFORM_SAMPLE_INTERVAL_MS,
} from "@frontend/app/state/batch-task-snapshot-store";
import type { ProjectWriteCommitRequest } from "@frontend/app/state/desktop-project-write";
import { useBatchTask } from "./use-batch-task";

const mocks = vi.hoisted(() => ({ api: vi.fn(), error: vi.fn(), toast: vi.fn(), export: vi.fn() }));
const t = create_text_resolver("zh-CN");
const commit = vi.fn(async ({ run }: ProjectWriteCommitRequest) => run());
let root: Root;
let store: ReturnType<typeof createBatchTaskSnapshotStore>;
let active_project: {
  batch_task: typeof store;
  update_task: (payload: Record<string, unknown>) => void;
};
let state: ReturnType<typeof useBatchTask>;
let revision: number;

vi.mock("@frontend/app/state/use-project-fetch", () => ({ useProjectFetch: () => mocks.api }));
vi.mock("@frontend/app/state/use-project-runtime", () => ({
  useProjectRuntimeSnapshot: () => ({ owner: null }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({ useI18n: () => ({ t }) }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.error,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    active_project,
    project_snapshot: { loaded: true },
    commit_project_write: commit,
  }),
  useBatchTaskSample: () => useSyncExternalStore(store.subscribeSample, store.getSample),
}));

/** 记录工作区最近一次渲染的任务状态。 */
function Probe() {
  state = useBatchTask({ onRequestExport: mocks.export });
  return null;
}

/** 用递增修订模拟同一工程连续收到的任务快照。 */
const snapshot = (
  tasks: readonly BatchTaskSnapshot[],
  output_tokens = 0,
): BatchTaskListSnapshot => ({
  ...empty_batch_task_list_snapshot(),
  project_path: "project.lg",
  revision: ++revision,
  activity: tasks[0]
    ? {
        id: tasks[0].run_id,
        start_time: 0,
        usage: { input_tokens: 0, reasoning_tokens: 0, output_tokens },
      }
    : null,
  tasks,
});

const translation = {
  ...create_batch_task_snapshot("translation", "translation", "standalone"),
  status: "running",
  translation: { operation: "translate", pending_item_ids: [] },
} as const;
const request = {
  ...create_batch_task_snapshot("request", "request", "agent"),
  status: "running",
} as const;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.api.mockReset();
  root = createRoot(document.createElement("div"));
  store = createBatchTaskSnapshotStore();
  revision = 0;
  active_project = {
    batch_task: store,
    update_task: (payload) => store.applySnapshot(read_batch_task_list_snapshot(payload)),
  };
  await act(async () => root.render(<Probe />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  store.dispose();
  vi.useRealTimers();
});

it("请求期间允许启动翻译，波形采样与均速平滑衰减并在任务结束后重置", async () => {
  vi.useFakeTimers({ now: 0 });
  await act(async () => store.applySnapshot(snapshot([request])));
  expect(state.translation_action_blocked).toBe(false);

  const mixed = snapshot([request, translation], (50 * TASK_WAVEFORM_SAMPLE_INTERVAL_MS) / 1_000);
  mocks.api.mockResolvedValueOnce({ batch_tasks: mixed });
  await act(async () => state.request_start_translation());
  expect(mocks.api).toHaveBeenCalledWith("/api/batch-translation/start", {
    operation: "translate",
    scope: { kind: "all" },
  });

  await act(async () => vi.advanceTimersByTimeAsync(TASK_WAVEFORM_SAMPLE_INTERVAL_MS));
  expect(state.task_waveform_history.at(-1)).toBe(50);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(state.task_waveform_history.at(-1)).toBe(0);
  expect(state.metrics.average_speed).toBeGreaterThan(0); // 短窗已归零，累计均速仍保留。

  await act(async () => store.applySnapshot(snapshot([])));
  expect(state.summary.speed_text).toBeNull();
  expect(state.task_waveform_history).toEqual([]);
});

it("切回工程首帧沿用后台累计的耗时、均速和波形", async () => {
  vi.useFakeTimers({ now: 0 });
  await act(async () => store.applySnapshot(snapshot([request])));
  await act(async () => root.render(null)); // 卸载工作区，保留工程。
  vi.advanceTimersByTime(TASK_WAVEFORM_SAMPLE_INTERVAL_MS);
  store.applySnapshot(snapshot([request], 100));
  vi.advanceTimersByTime(TASK_WAVEFORM_SAMPLE_INTERVAL_MS);

  await act(async () => root.render(<Probe />));
  const elapsed = (2 * TASK_WAVEFORM_SAMPLE_INTERVAL_MS) / 1_000;
  expect(state.metrics.elapsed_seconds).toBe(elapsed);
  expect(state.metrics.average_speed).toBe(100 / elapsed);
  expect(state.task_waveform_history).toEqual([0, 0, 100 / elapsed]);
});

it("停止确认固定打开时的批次，清空译文经工程写入口提交", async () => {
  await act(async () => store.applySnapshot(snapshot([translation, request])));
  await act(async () => state.request_task_action_confirmation("stop"));
  const next = { ...request, run_id: "next" };
  await act(async () => store.applySnapshot(snapshot([translation, request, next])));
  const stopping = snapshot([
    { ...translation, status: "stopping" },
    { ...request, status: "stopping" },
    next,
  ]);
  mocks.api.mockResolvedValueOnce({ batch_tasks: stopping });
  await act(async () => state.confirm_task_action());
  expect(mocks.api).toHaveBeenCalledWith("/api/batch-task/stop", {
    run_ids: ["translation", "request"],
  });
  expect(store.getSnapshot()).toEqual(stopping);

  mocks.api.mockResolvedValueOnce({ accepted: true });
  await act(async () => state.request_task_action_confirmation("reset-all"));
  await act(async () => state.confirm_task_action());
  expect(mocks.api).toHaveBeenCalledWith("/api/workbench/translation/reset", { mode: "all" });
  expect(commit).toHaveBeenCalledOnce();
});

it("独立翻译按完成回执通知一次，仅无失败完成触发导出", async () => {
  const cases = [
    ["translate", "done", 0, "success", 1],
    ["retranslate", "done", 3, "warning", 0],
    ["translate", "stopped", 0, "info", 0],
  ] as const;
  for (const [index, [operation, status, failed, tone, exports]] of cases.entries()) {
    mocks.toast.mockClear();
    mocks.export.mockClear();
    const run = { ...translation, run_id: `run-${index}` };
    await act(async () => store.applySnapshot(snapshot([run])));
    const finished = {
      ...snapshot([]),
      last_translation: { run_id: run.run_id, operation, status, failed },
    };
    await act(async () => store.applySnapshot(finished));
    await act(async () => store.applySnapshot({ ...finished, revision: ++revision }));
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(mocks.toast.mock.calls[0]?.[0]).toBe(tone);
    expect(mocks.export).toHaveBeenCalledTimes(exports);
  }
});
