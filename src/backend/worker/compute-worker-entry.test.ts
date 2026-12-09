import { afterEach, describe, expect, it, vi } from "vitest";

import { prepare_quality_statistics_task_input } from "../../shared/quality/quality-statistics-input";
import { install_worker_threads_mock } from "../../test/worker-port-harness";
import type { ComputeWorkerIncomingMessage } from "./compute-worker-entry";
import type { ComputeWorkerTask } from "./compute-worker-task";

function create_task(): ComputeWorkerTask {
  return {
    type: "quality_rule_statistics",
    input: {
      ...prepare_quality_statistics_task_input({
        rule_key: "glossary",
        entries: [{ entry_id: "hp", src: "HP" }],
        items: [{ src: "HP + 1", dst: "" }],
      }),
      include_subset_parents: true,
    },
  };
}

describe("Compute worker entry", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("node:worker_threads");
    vi.doUnmock("./compute-worker-task");
  });

  it("按 id 回传结果、运行中取消返回结构化错误，迟到取消不污染后续复用 id", async () => {
    const harness = install_worker_threads_mock<ComputeWorkerIncomingMessage>();
    const task = create_task();
    const pending = Promise.withResolvers<Record<string, unknown>>();
    const run_compute_worker_task = vi
      .fn()
      .mockResolvedValueOnce({ phase: "first" })
      .mockResolvedValueOnce({ phase: "reused" })
      .mockImplementationOnce(() => pending.promise);
    vi.doMock("./compute-worker-task", () => ({ run_compute_worker_task }));
    await import("./compute-worker-entry");

    // 1. 正常完成 + 迟到取消不影响复用同一 id
    harness.emit({ id: "t1", type: "run", task });
    await vi.waitFor(() =>
      expect(harness.postMessage).toHaveBeenLastCalledWith({
        id: "t1",
        ok: true,
        data: { phase: "first" },
      }),
    );
    harness.emit({ id: "t1", type: "cancel" });
    harness.emit({ id: "t1", type: "run", task });
    await vi.waitFor(() =>
      expect(harness.postMessage).toHaveBeenLastCalledWith({
        id: "t1",
        ok: true,
        data: { phase: "reused" },
      }),
    );

    // 2. 运行中取消返回结构化错误
    harness.emit({ id: "t2", type: "run", task });
    await vi.waitFor(() => expect(run_compute_worker_task).toHaveBeenCalledTimes(3));
    harness.emit({ id: "t2", type: "cancel" });
    pending.resolve({ phase: "late" });
    await vi.waitFor(() =>
      expect(harness.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "t2",
          ok: false,
          error: expect.objectContaining({
            message: "Compute worker task was cancelled.",
            context: { worker_task_type: "quality_rule_statistics" },
          }),
        }),
      ),
    );
  });
});
