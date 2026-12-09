import { beforeEach, describe, expect, it, vi } from "vitest";

import { prepare_quality_statistics_task_input } from "../../shared/quality/quality-statistics-input";
import { ComputeWorkerClient } from "./compute-worker-client";
import type { ComputeWorkerTask } from "./compute-worker-task";

const worker_threads_mock = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  class FakeWorker {
    static instances: FakeWorker[] = [];
    private readonly listeners = new Map<string, Listener[]>();
    constructor(_url: URL) {
      FakeWorker.instances.push(this);
    }
    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }
    postMessage(_msg: unknown): void {}
    async terminate(): Promise<number> {
      this.emit("exit", 0);
      return 0;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const fn of this.listeners.get(event) ?? []) fn(...args);
    }
  }
  return { FakeWorker };
});

vi.mock("node:worker_threads", () => ({
  default: { Worker: worker_threads_mock.FakeWorker },
  Worker: worker_threads_mock.FakeWorker,
}));

function quality_task(pattern: string): ComputeWorkerTask {
  return {
    type: "quality_rule_statistics",
    input: {
      ...prepare_quality_statistics_task_input({
        rule_key: "glossary",
        entries: [{ entry_id: pattern, src: pattern }],
        items: [{ src: `${pattern} appeared`, dst: "" }],
      }),
      include_subset_parents: true,
    },
  };
}

describe("ComputeWorkerClient", () => {
  beforeEach(() => {
    worker_threads_mock.FakeWorker.instances.length = 0;
  });

  it("in_process 顺序执行、单独取消排队或活动任务，dispose 拒绝全部未决与新任务", async () => {
    const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });

    const ac_queued = new AbortController();
    const t1 = client.run(quality_task("HP"), new AbortController().signal);
    const t2 = client.run(quality_task("MP"), ac_queued.signal);
    ac_queued.abort();
    await expect(t1).resolves.toMatchObject({ hits_by_entry_id: { HP: 1 } });
    await expect(t2).rejects.toMatchObject({ code: "runtime.cancelled" });

    const ac_active = new AbortController();
    const active = client.run(quality_task("HP"), ac_active.signal);
    const next = client.run(quality_task("MP"), new AbortController().signal);
    ac_active.abort();
    await expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    await expect(next).resolves.toMatchObject({ hits_by_entry_id: { MP: 1 } });

    const running = client.run(quality_task("HP"), new AbortController().signal);
    const queued = client.run(quality_task("MP"), new AbortController().signal);
    await client.dispose();
    await expect(running).rejects.toMatchObject({ code: "runtime.disposed" });
    await expect(queued).rejects.toMatchObject({ code: "runtime.disposed" });
    await expect(
      client.run(quality_task("TP"), new AbortController().signal),
    ).rejects.toMatchObject({
      code: "runtime.disposed",
    });
  });

  it("worker 即使以 code 0 意外退出也拒绝活动任务并重建线程", async () => {
    const client = new ComputeWorkerClient({
      execution: {
        kind: "worker_threads",
        gamePrepareWorkerEntryUrl: new URL("file:///game.js"),
        computeWorkerEntryUrl: new URL("file:///compute.js"),
        planningWorkerEntryUrl: new URL("file:///planning.js"),
        workUnitWorkerEntryUrl: new URL("file:///work-unit.js"),
      },
    });
    const worker = worker_threads_mock.FakeWorker.instances[0]!;
    const task = client.run(quality_task("HP"), new AbortController().signal);
    worker.emit("exit", 0);
    await expect(task).rejects.toThrow("Compute worker exited: 0");
    expect(worker_threads_mock.FakeWorker.instances).toHaveLength(2);
    await client.dispose();
  });
});
