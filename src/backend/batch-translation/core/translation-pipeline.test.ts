import { afterEach, describe, expect, it, vi } from "vitest";
import { TASK_PIPELINE_COMMIT_INTERVAL_MS, TranslationPipeline } from "./translation-pipeline";

function context(id: number) {
  return {
    work_unit_id: String(id),
    items: [],
    exhausted_item_ids: [],
    precedings: [],
    followings: [],
    retry_count: 0,
  };
}

function commit(id: number) {
  return {
    items: [],
    exhausted_item_ids: [],
    input_tokens: id,
    reasoning_tokens: 0,
    output_tokens: 0,
  };
}

describe("TranslationPipeline", () => {
  afterEach(() => vi.useRealTimers());

  it("高并发调度严格受限于动态额度，支持升档补发、降档自然收束与千级完成不遗漏", async () => {
    let active = 0;
    let peak = 0;
    const all_committed: number[] = [];
    await new TranslationPipeline({
      read_concurrency_limit: () => 500,
      signal: new AbortController().signal,
      execute: async (unit) => {
        peak = Math.max(peak, ++active);
        await new Promise<void>((r) => setImmediate(r));
        active -= 1;
        return { commit_entries: [commit(Number(unit.work_unit_id))], retry_contexts: [] };
      },
      commit: async (entries) => {
        all_committed.push(...entries.map((e) => e.input_tokens));
      },
    }).run(Array.from({ length: 1000 }, (_, i) => context(i)));
    expect(peak).toBe(500);
    expect(active).toBe(0);
    expect(all_committed.sort((a, b) => a - b)).toEqual(Array.from({ length: 1000 }, (_, i) => i));

    vi.useFakeTimers();
    let limit = 4;
    let hold = true;
    const releases: Array<() => void> = [];
    const committed: number[] = [];
    const run = new TranslationPipeline({
      read_concurrency_limit: () => limit,
      signal: new AbortController().signal,
      execute: async (unit) => {
        if (hold) await new Promise<void>((r) => releases.push(r));
        return { commit_entries: [commit(Number(unit.work_unit_id))], retry_contexts: [] };
      },
      commit: async (entries) => {
        committed.push(...entries.map((e) => e.input_tokens));
      },
    }).run(Array.from({ length: 10 }, (_, i) => context(i + 1)));

    expect(releases).toHaveLength(4);
    limit = 6;
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(7);
    limit = 2;
    for (const r of releases.slice(1, 5)) r();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(7);
    releases[5]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(8);
    hold = false;
    for (const r of releases) r();
    await run;
    expect(committed.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("优先调度切分重试队列，取消时停止补发并等待活动任务全部收束", async () => {
    const serial_exec: number[] = [];
    await new TranslationPipeline({
      read_concurrency_limit: () => 1,
      signal: new AbortController().signal,
      execute: async (unit) => {
        const id = Number(unit.work_unit_id);
        serial_exec.push(id);
        return { commit_entries: [commit(id)], retry_contexts: id === 1 ? [context(100)] : [] };
      },
      commit: async () => {},
    }).run([context(1), context(2)]);
    expect(serial_exec).toEqual([1, 100, 2]);

    vi.useFakeTimers();
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    const executed: number[] = [];
    let done = false;
    const run = new TranslationPipeline({
      read_concurrency_limit: () => 4,
      signal: controller.signal,
      execute: async (unit) => {
        const id = Number(unit.work_unit_id);
        executed.push(id);
        if (id === 1)
          return { commit_entries: [], retry_contexts: [10, 11, 12, 13, 14].map(context) };
        await new Promise<void>((r) => releases.push(r));
        return { commit_entries: [], retry_contexts: [] };
      },
      commit: async () => {},
    })
      .run([context(1)])
      .then(() => {
        done = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(executed).toEqual([1, 10, 11, 12, 13]);
    controller.abort();
    releases[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    expect(executed).toEqual([1, 10, 11, 12, 13]);
    for (const r of releases.slice(1)) r();
    await run;
    expect(done).toBe(true);
  });

  it("按 500ms 窗口批量提交结果，并将定时提交中的异常回传调用方", async () => {
    vi.useFakeTimers();
    const committed: number[][] = [];
    let release = () => {};
    let fail_commit = false;
    const make = () =>
      new TranslationPipeline({
        read_concurrency_limit: () => 1,
        signal: new AbortController().signal,
        execute: async (unit) => {
          if (Number(unit.work_unit_id) === 2) await new Promise<void>((r) => (release = r));
          return { commit_entries: [commit(Number(unit.work_unit_id))], retry_contexts: [] };
        },
        commit: async (entries) => {
          if (fail_commit) throw new Error("提交失败");
          committed.push(entries.map((e) => e.input_tokens));
        },
      });

    const ok_run = make().run([context(1), context(2)]);
    await vi.advanceTimersByTimeAsync(TASK_PIPELINE_COMMIT_INTERVAL_MS - 1);
    expect(committed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(committed).toEqual([[1]]);
    release();
    await ok_run;
    expect(committed).toEqual([[1], [2]]);

    fail_commit = true;
    const err_run = make().run([context(1), context(2)]);
    const caught = expect(err_run).rejects.toThrow("提交失败");
    await vi.advanceTimersByTimeAsync(TASK_PIPELINE_COMMIT_INTERVAL_MS);
    release();
    await caught;
  });

  it("worker 异常时中止并等待在途 worker 收束，不再派发后续单元或提交", async () => {
    const executed: number[] = [];
    const committed: number[] = [];
    let release_second = () => {};
    let second_saw_abort = false;
    let settled = false;
    const run = new TranslationPipeline({
      read_concurrency_limit: () => 2,
      signal: new AbortController().signal,
      execute: async (unit, signal) => {
        const id = Number(unit.work_unit_id);
        executed.push(id);
        if (id === 1) throw new Error("worker 失败");
        if (id === 2) {
          await new Promise<void>((r) => (release_second = r));
          second_saw_abort = signal.aborted;
        }
        return { commit_entries: [commit(id)], retry_contexts: [] };
      },
      commit: async (entries) => {
        committed.push(...entries.map((e) => e.input_tokens));
      },
    })
      .run([context(1), context(2), context(3)])
      .then(
        () => {
          settled = true;
          return { ok: true as const };
        },
        (error: unknown) => {
          settled = true;
          return { ok: false as const, error };
        },
      );

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(executed).toEqual([1, 2]);
    release_second();
    const res = await run;
    expect(res).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: "worker 失败" }),
    });
    expect(second_saw_abort).toBe(true);
    expect(executed).toEqual([1, 2]);
    expect(committed).toEqual([]);
  });
});
