import { afterEach, describe, expect, it, vi } from "vitest";
import { empty_batch_task_progress } from "../../domain/batch-task";
import { ProjectOperationGate } from "../runtime-operation-gate";
import {
  BATCH_TASK_REQUEST_STATE_PUBLISH_INTERVAL_MS,
  BatchTaskRuntime,
  type BatchTaskRunHandle,
} from "./batch-task-runtime";

function setup() {
  const gate = new ProjectOperationGate();
  return { runtime: new BatchTaskRuntime("project.lg", gate), gate };
}
const deferred = <T>() => Promise.withResolvers<T>();
afterEach(() => vi.useRealTimers());

describe("BatchTaskRuntime", () => {
  it("并发批次互斥规则：翻译独占写入、通用请求与翻译并存、按 run_id 定向停止并在 dispose 排空", async () => {
    const { runtime, gate } = setup();
    const lease = gate.begin_runtime("agent");
    const signal = new AbortController().signal;
    const req1 = runtime.begin_under_agent(lease, signal, "request");
    await expect(gate.run_project_write(() => "ok")).resolves.toBe("ok");

    const trans = runtime.begin_standalone();
    expect(() => runtime.begin_under_agent(lease, signal, "translation")).toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await expect(gate.run_project_write(() => {})).rejects.toMatchObject({ code: "runtime.busy" });
    const req2 = runtime.begin_under_agent(lease, signal, "request");

    const w1 = deferred<"done">();
    const wt = deferred<"done">();
    await runtime.execute(req1, () => w1.promise);
    await runtime.execute(trans, () => wt.promise);
    expect(await runtime.request_stop([req1.run_id])).toBe(true);
    expect([req1.signal.aborted, trans.signal.aborted, req2.signal.aborted]).toEqual([
      true,
      false,
      false,
    ]);
    w1.resolve("done");
    expect(await req1.completion).toMatchObject({ status: "stopped", stop_source: "user" });
    expect(await runtime.request_stop([req1.run_id])).toBe(false);

    const closing = runtime.dispose();
    expect([trans.signal.aborted, req2.signal.aborted]).toEqual([true, true]);
    wt.resolve("done");
    await closing;
    for (const h of [trans, req2]) {
      expect(await h.completion).toMatchObject({ status: "stopped", stop_source: "shutdown" });
    }
    expect(runtime.build_snapshot().tasks).toEqual([]);
    expect(gate.get_snapshot()).toMatchObject({ agent: true, batchTranslation: false });
    gate.finish_runtime(lease);
  });

  it("Agent 校验 lease 并单向传播父取消，释放租约后保留 Agent owner 且终态后父取消不改写结果", async () => {
    const { runtime, gate } = setup();
    const lease = gate.begin_runtime("agent");
    const parent = new AbortController();
    expect(() => runtime.begin_under_agent({ owner: "agent" }, parent.signal, "request")).toThrow();

    const trans = runtime.begin_under_agent(lease, new AbortController().signal, "translation");
    await expect(gate.run_project_write(() => {})).rejects.toMatchObject({ code: "runtime.busy" });
    await runtime.execute(trans, async () => "done");
    await trans.completion;
    expect(gate.get_snapshot()).toMatchObject({ batchTranslation: false, agent: true });

    const req = runtime.begin_under_agent(lease, parent.signal, "request");
    const work = deferred<"done">();
    await runtime.execute(req, () => work.promise);
    parent.abort();
    expect(await runtime.request_stop([req.run_id])).toBe(false);
    work.resolve("done");
    expect(await req.completion).toMatchObject({ status: "stopped", stop_source: "parent" });

    // 终态发布期间父取消不改写 done
    const late_parent = new AbortController();
    runtime.subscribe((_s, [snap]) => {
      if (snap?.status === "done") late_parent.abort();
    });
    const done_handle = runtime.begin_under_agent(lease, late_parent.signal, "request");
    await runtime.execute(done_handle, async () => "done");
    const completed = await done_handle.completion;
    expect(completed.status).toBe("done");
    expect(completed.stop_source).toBeUndefined();
    gate.finish_runtime(lease);
    await runtime.dispose();
  });

  it("聚合活动周期用量、保留已结束并行批次贡献、下一轮清零并按确认范围停止", async () => {
    const { runtime, gate } = setup();
    const agent = gate.begin_runtime("agent");
    const parent = new AbortController().signal;
    const trans = runtime.begin_standalone();
    const req = runtime.begin_under_agent(agent, parent, "request");
    const wt = deferred<"done">();
    const wr = deferred<"done">();
    await runtime.execute(trans, () => wt.promise);
    await runtime.execute(req, () => wr.promise);
    await runtime.publish_progress(trans, {
      ...empty_batch_task_progress("item", 1),
      input_tokens: 70,
      reasoning_tokens: 2,
      output_tokens: 12,
    });
    await runtime.publish_progress(req, {
      ...empty_batch_task_progress("request", 1),
      input_tokens: 30,
      reasoning_tokens: 8,
      output_tokens: 9,
    });

    const snapshot = runtime.build_snapshot();
    expect(snapshot.activity).toEqual({
      id: trans.run_id,
      start_time: expect.any(Number),
      usage: { input_tokens: 100, reasoning_tokens: 10, output_tokens: 21 },
    });

    const later = runtime.begin_under_agent(agent, parent, "request");
    const wl = deferred<"done">();
    await runtime.execute(later, () => wl.promise);
    await runtime.request_stop(snapshot.tasks.map((t) => t.run_id));
    expect([trans.signal.aborted, req.signal.aborted, later.signal.aborted]).toEqual([
      true,
      true,
      false,
    ]);

    wt.resolve("done");
    await trans.completion;
    expect(runtime.build_snapshot().activity).toEqual(snapshot.activity);
    wr.resolve("done");
    wl.resolve("done");
    await Promise.all([req.completion, later.completion]);
    expect(runtime.build_snapshot()).toMatchObject({ activity: null, tasks: [] });

    runtime.begin_standalone();
    expect(runtime.build_snapshot().activity?.usage).toEqual({
      input_tokens: 0,
      reasoning_tokens: 0,
      output_tokens: 0,
    });
    await runtime.dispose();
    gate.finish_runtime(agent);
  });

  it("接入点、压力与恢复状态共用节流窗口、隔离输入、拒绝旧运行更新并在终态清空", async () => {
    vi.useFakeTimers();
    const { runtime, gate } = setup();
    const frames: Array<{ status: string; count: number; model?: string }> = [];
    const endpoint = {
      id: "fixture",
      provider_name: "测试",
      model_id: "effective",
      thinking_level: "LOW" as const,
    };
    runtime.subscribe((_s, [snap]) => {
      if (snap)
        frames.push({
          status: snap.status,
          count: snap.request_in_flight_count,
          ...(snap.endpoint ? { model: snap.endpoint.model_id } : {}),
        });
    });
    const work = deferred<"done">();
    const handle = runtime.begin_standalone();
    await runtime.execute(handle, () => work.promise);
    frames.length = 0;

    const recovery = { phase: "waiting" as const, retry_count: 3, retry_at: Date.now() + 60_000 };
    runtime.update_endpoint(handle, endpoint);
    runtime.update_request_state(handle, {
      request_in_flight_count: 1,
      request_recovery: recovery,
    });
    recovery.retry_count = 99;
    runtime.update_request_state(handle, { request_in_flight_count: 2, request_recovery: null });
    await vi.advanceTimersByTimeAsync(BATCH_TASK_REQUEST_STATE_PUBLISH_INTERVAL_MS - 1);
    expect(frames).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toEqual([{ status: "requested", count: 2, model: "effective" }]);

    // 重复相同 endpoint 不重发
    runtime.update_endpoint(handle, endpoint);
    await vi.advanceTimersByTimeAsync(BATCH_TASK_REQUEST_STATE_PUBLISH_INTERVAL_MS);
    expect(frames).toHaveLength(1);

    work.resolve("done");
    await handle.completion;
    expect(frames.at(-1)).toEqual({ status: "done", count: 0, model: "effective" });
    expect(gate.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // 旧 handle 进度与状态更新均被忽略
    const next = runtime.begin_standalone();
    await runtime.publish_progress(next, empty_batch_task_progress("item", 1));
    await runtime.publish_progress(handle, empty_batch_task_progress("item", 99));
    runtime.update_request_state(handle, {
      request_in_flight_count: 5,
      request_recovery: recovery,
    });
    expect(runtime.build_snapshot().tasks[0]).toMatchObject({
      progress: { total: 1 },
      request_in_flight_count: 0,
      request_recovery: null,
    });
    await runtime.dispose();
    await next.completion;
  });

  it("用户停止锁定首次来源，收尾期间受理停止仍进入 stopped，预约期停止保留来源", async () => {
    vi.useFakeTimers();
    const { runtime } = setup();
    const work = deferred<"done">();
    const publishing = deferred<void>();
    const release = deferred<void>();
    const unsub = runtime.subscribe((_s, [snap]) => {
      if (snap?.status === "requested" && snap.request_in_flight_count > 0) {
        publishing.resolve();
        return release.promise;
      }
    });
    const h = runtime.begin_standalone();
    await runtime.execute(h, () => work.promise);
    runtime.update_request_state(h, { request_in_flight_count: 1, request_recovery: null });
    await vi.advanceTimersByTimeAsync(BATCH_TASK_REQUEST_STATE_PUBLISH_INTERVAL_MS);
    await publishing.promise;
    work.resolve("done");
    expect(await runtime.request_stop([h.run_id])).toBe(true);
    release.resolve();
    expect(await h.completion).toMatchObject({ status: "stopped", stop_source: "user" });
    unsub();

    // 预约发布期失败 + 停止
    const rel_res = deferred<void>();
    const err = new Error("reservation failed");
    runtime.subscribe(async (_s, [snap]) => {
      if (snap?.status === "requested") {
        await rel_res.promise;
        throw err;
      }
    });
    const h2 = runtime.begin_standalone();
    const runner = vi.fn(async () => "done" as const);
    const exec = runtime.execute(h2, runner);
    await runtime.request_stop([h2.run_id]);
    rel_res.resolve();
    await expect(exec).rejects.toMatchObject({
      cause: err,
      result: { status: "error", stop_source: "user" },
    });
    expect(runner).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("standalone 等待终态订阅完成后释放租约，租约释放回调内可启动下一批且不串味", async () => {
    const { runtime, gate } = setup();
    const work = deferred<"done">();
    const terminal = deferred<void>();
    const unsub = runtime.subscribe((_s, [snap]) =>
      snap?.status === "done" ? terminal.promise : undefined,
    );
    const first = runtime.begin_standalone();
    await runtime.execute(first, () => work.promise);
    const settled = vi.fn();
    void first.completion.then(settled);
    const progress = { ...empty_batch_task_progress("item", 2), succeeded: 2 };
    await runtime.publish_progress(first, progress);
    let next: BatchTaskRunHandle | undefined;
    const unsub_gate = gate.subscribe((s) => {
      if (!s.batchTranslation && next === undefined) next = runtime.begin_standalone();
    });
    work.resolve("done");
    await vi.waitFor(() => expect(runtime.build_snapshot().last_translation?.status).toBe("done"));
    expect(settled).not.toHaveBeenCalled();
    expect(gate.get_snapshot().batchTranslation).toBe(true);
    expect(await runtime.request_stop([first.run_id])).toBe(false);
    terminal.resolve();
    const completed = await first.completion;
    progress.succeeded = 20;
    expect(completed).toMatchObject({ status: "done", progress: { succeeded: 2 } });
    expect(runtime.build_snapshot().tasks[0]?.run_id).toBe(next?.run_id);
    unsub();
    unsub_gate();
    await runtime.dispose();
  });

  it.each([
    "reserve_listener",
    "executor",
    "executor_after_stop",
    "finalize",
    "terminal_listener",
  ] as const)("%s 故障均发布 error 终态并释放租约", async (mode) => {
    const { runtime, gate } = setup();
    const failure = new Error(`fail:${mode}`);
    if (mode === "reserve_listener" || mode === "terminal_listener") {
      runtime.subscribe((_s, [snap]) => {
        if (snap?.status === (mode === "reserve_listener" ? "requested" : "done")) throw failure;
      });
    }
    const handle = runtime.begin_standalone();
    const work = deferred<void>();
    const exec = runtime.execute(
      handle,
      async () => {
        if (mode === "executor") throw failure;
        if (mode === "executor_after_stop") {
          await work.promise;
          throw failure;
        }
        return "done";
      },
      mode === "finalize"
        ? async () => {
            throw failure;
          }
        : undefined,
    );
    if (mode === "executor_after_stop") {
      await exec;
      await runtime.request_stop([handle.run_id]);
      work.resolve();
    } else if (mode === "reserve_listener") {
      await expect(exec).rejects.toBe(failure);
    } else {
      await exec;
    }
    await expect(handle.completion).rejects.toMatchObject(
      mode === "reserve_listener"
        ? { message: failure.message }
        : {
            cause: failure,
            result: {
              status: "error",
              ...(mode === "executor_after_stop" ? { stop_source: "user" } : {}),
            },
          },
    );
    expect(gate.busy).toBe(false);
    await runtime.dispose();
  });
});
