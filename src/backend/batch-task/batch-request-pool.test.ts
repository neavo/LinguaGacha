import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchTaskRequestState } from "../../domain/batch-task";
import { log_error_from_message } from "../../shared/error";
import { providers } from "../../test/model-provider-fixture";
import type { LLMClientPort, LLMRequestBody, LLMRequestResult } from "../llm/llm-types";
import { BatchRequestPool } from "./batch-request-pool";
import {
  ACP_AUTO_CONCURRENCY_INITIAL,
  ACP_AUTO_CONCURRENCY_MAX,
  AUTO_CONCURRENCY_INITIAL,
  AUTO_CONCURRENCY_MAX,
} from "./request-rate";

const failure = () => response({ http_status: 429, request_error: log_error_from_message("限流") });

function response(overrides: Partial<LLMRequestResult> = {}): LLMRequestResult {
  return {
    usage_complete: true,
    response_result: "ok",
    response_think: "",
    input_tokens: 0,
    reasoning_tokens: 0,
    output_tokens: 0,
    cancelled: false,
    timeout: false,
    ...overrides,
  };
}

function body(id = "unit"): LLMRequestBody {
  return {
    run_id: "run",
    work_unit_id: id,
    model: {},
    config_snapshot: {},
    messages: [{ role: "user", content: id }],
  };
}

const deferred = () => Promise.withResolvers<LLMRequestResult>();

function setup(
  request: LLMClientPort["request"],
  keys = "A",
  threshold = { concurrency_limit: 8, rpm_limit: 0 },
  timeout_ms = 120_000,
  pool = new BatchRequestPool(providers),
) {
  const state = vi.fn<(state: BatchTaskRequestState) => void>();
  const failures = vi.fn();
  const model = { api_key: keys, threshold };
  return {
    pool,
    state,
    failures,
    session: pool.open_session({
      model,
      timeout_ms,
      dispatch: (req: LLMRequestBody, signal) => request({ ...req, model }, signal),
      on_state: state,
      on_failure: failures,
    }),
  };
}

describe("BatchRequestPool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("自动并发按类型封顶、空闲后重置，普通远端按活跃批次 RPM 收紧，显式配置保持额度", async () => {
    const pool = new BatchRequestPool(providers);
    const base = {
      timeout_ms: 60_000,
      on_state: vi.fn(),
      on_failure: vi.fn(),
      dispatch: async () => response(),
    };
    const acp = { provider: "antigravity", model_id: "a" };
    const a = pool.open_session({ ...base, model: acp });
    expect(a.read_concurrency_limit()).toBe(ACP_AUTO_CONCURRENCY_INITIAL);
    for (let i = 0; i < ACP_AUTO_CONCURRENCY_MAX; i++) {
      const p = a.request("ok", new AbortController().signal);
      await vi.advanceTimersByTimeAsync(1_000);
      await p;
    }
    expect(a.read_concurrency_limit()).toBe(ACP_AUTO_CONCURRENCY_MAX);
    const b = pool.open_session({
      ...base,
      model: { ...acp, model_id: "b", threshold: { concurrency_limit: 12, rpm_limit: 2 } },
    });
    expect([a.read_concurrency_limit(), b.read_concurrency_limit()]).toEqual([
      ACP_AUTO_CONCURRENCY_MAX,
      ACP_AUTO_CONCURRENCY_MAX,
    ]);
    b.close();
    a.close();

    const http = {
      api_url: "https://example.test/v1/chat/completions",
      model_id: "shared",
      api_key: "K",
    };
    const h1 = pool.open_session({ ...base, model: http });
    for (let i = 0; i < AUTO_CONCURRENCY_MAX; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await h1.request("ok", new AbortController().signal);
    }
    expect(h1.read_concurrency_limit()).toBe(AUTO_CONCURRENCY_MAX);
    const h2 = pool.open_session({ ...base, model: { ...http, threshold: { rpm_limit: 2 } } });
    expect(h1.read_concurrency_limit()).toBe(2);
    h2.close();
    expect(h1.read_concurrency_limit()).toBe(AUTO_CONCURRENCY_INITIAL);
    h1.close();
    expect(pool.open_session({ ...base, model: http }).read_concurrency_limit()).toBe(
      AUTO_CONCURRENCY_INITIAL,
    );

    for (const [concurrency_limit, rpm_limit, expected] of [
      [64, 0, 64],
      [0, 60, 60],
      [16, 60, 16],
    ] as const) {
      let n = 0;
      const { session } = setup(async () => (++n === 1 ? failure() : response()), "E", {
        concurrency_limit,
        rpm_limit,
      });
      const pending = session.request(body(), new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.read_concurrency_limit()).toBe(expected);
      await vi.advanceTimersByTimeAsync(30_000);
      await pending;
      expect(session.read_concurrency_limit()).toBe(expected);
    }
    pool.dispose();
  });

  it("同远端资源共享并发与 RPM 并在积压批次间轮转，取消队首后继续按序推进", async () => {
    const pool = new BatchRequestPool(providers);
    const first = deferred();
    const calls: string[] = [];
    const dispatch = vi.fn((id: string) => {
      calls.push(id);
      return id === "a0" ? first.promise : Promise.resolve(response());
    });
    const model = {
      api_url: "https://example.test/v1/chat/completions",
      model_id: "shared",
      api_key: "A",
      threshold: { concurrency_limit: 1, rpm_limit: 60 },
    };
    const opts = { timeout_ms: 120_000, dispatch, on_state: vi.fn(), on_failure: vi.fn() };
    const a = pool.open_session({ ...opts, model: { ...model, id: "text" } });
    const b = pool.open_session({
      ...opts,
      model: {
        ...model,
        id: "media",
        provider: "openai",
        threshold: { concurrency_limit: 4, rpm_limit: 120 },
        api_url: "https://example.test/v1",
      },
    });
    const signal = new AbortController().signal;
    const cancel = new AbortController();
    const first_req = a.request("a0", signal);
    const dropped = a.request("a-drop", cancel.signal).catch((e: unknown) => e);
    const rest = Promise.all([
      a.request("a1", signal),
      b.request("b0", signal),
      a.request("a2", signal),
    ]);
    cancel.abort();
    expect(await dropped).toMatchObject({ code: "runtime.cancelled" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(["a0"]);
    first.resolve(response());
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([first_req, rest]);
    expect(calls).toEqual(["a0", "a1", "b0", "a2"]);
    pool.dispose();
  });

  it("跨批次共享 429 退让与冷却，取消一批保留另一批恢复资格；不可重试错误只拒绝对应项", async () => {
    const pool = new BatchRequestPool(providers);
    const first = deferred();
    const second = deferred();
    const dispatch = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(response());
    const sa = vi.fn<(s: BatchTaskRequestState) => void>();
    const sb = vi.fn<(s: BatchTaskRequestState) => void>();
    const opts = { model: { api_key: "k" }, dispatch, timeout_ms: 120_000, on_failure: vi.fn() };
    const a = pool.open_session({ ...opts, on_state: sa });
    const b = pool.open_session({ ...opts, on_state: sb });
    const ac = new AbortController();
    const cancelled = a.request("a", ac.signal).catch((e: unknown) => e);
    const waiting = b.request("b", new AbortController().signal);
    first.resolve(failure());
    second.resolve(failure());
    await vi.advanceTimersByTimeAsync(0);
    expect(sa.mock.lastCall?.[0].request_recovery).toEqual({
      phase: "waiting",
      retry_count: 0,
      retry_at: 15_000,
    });
    expect(sb.mock.lastCall?.[0].request_recovery).toEqual({
      phase: "waiting",
      retry_count: 0,
      retry_at: 15_000,
    });
    expect(a.read_concurrency_limit()).toBe(2);
    ac.abort();
    expect(await cancelled).toMatchObject({ code: "runtime.cancelled" });
    expect(sa.mock.lastCall?.[0].request_recovery).toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(waiting).resolves.toMatchObject({ response_result: "ok" });

    const d2 = vi.fn(async (id: string) =>
      id === "bad"
        ? response({
            http_status: 401,
            retryable: false,
            request_error: log_error_from_message("Auth"),
          })
        : response(),
    );
    const s1 = pool.open_session({
      model: { api_key: "k2", threshold: { concurrency_limit: 1 } },
      dispatch: d2,
      timeout_ms: 120_000,
      on_state: vi.fn(),
      on_failure: vi.fn(),
    });
    const s2 = pool.open_session({
      model: { api_key: "k2", threshold: { concurrency_limit: 1 } },
      dispatch: d2,
      timeout_ms: 120_000,
      on_state: vi.fn(),
      on_failure: vi.fn(),
    });
    const c2 = new AbortController();
    const f1 = s1.request("bad", c2.signal);
    const q1 = s1.request("skip", c2.signal).catch((e: unknown) => e);
    const ok2 = s2.request("ok", new AbortController().signal);
    await expect(f1).rejects.toMatchObject({ code: "model.provider_failed" });
    c2.abort();
    expect(await q1).toMatchObject({ code: "runtime.cancelled" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(ok2).resolves.toMatchObject({ response_result: "ok" });
    expect(d2.mock.calls.map(([id]) => id)).toEqual(["bad", "ok"]);
    pool.dispose();
  });

  it("429 Retry-After 遵循上下限，同波保留最晚截止时间", async () => {
    for (const [retry_after_ms, request_timeout, expected] of [
      [undefined, 120, 15_000],
      [10_000, 120, 15_000],
      [90_000, 120, 90_000],
      [180_000, 120, 120_000],
      [90_000, 10, 15_000],
    ] as const) {
      vi.setSystemTime(0);
      const req = vi
        .fn<LLMClientPort["request"]>()
        .mockResolvedValueOnce(
          response({
            ...failure(),
            ...(retry_after_ms === undefined ? {} : { retry_after_ms }),
            http_received_at: 0,
          }),
        )
        .mockResolvedValue(response());
      const { session } = setup(req, "A", undefined, request_timeout * 1_000);
      const p = session.request(
        { ...body(), config_snapshot: { request_timeout } },
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(req).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(req).toHaveBeenCalledTimes(2);
    }

    vi.setSystemTime(0);
    const d1 = deferred();
    const d2 = deferred();
    const req = vi
      .fn<LLMClientPort["request"]>()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockResolvedValue(response());
    const { session } = setup(req);
    const ps = [1, 2].map(() =>
      session.request(
        { ...body(), config_snapshot: { request_timeout: 120 } },
        new AbortController().signal,
      ),
    );
    d1.resolve(response({ ...failure(), retry_after_ms: 90_000, http_received_at: 0 }));
    await vi.advanceTimersByTimeAsync(60_000);
    d2.resolve(response({ ...failure(), retry_after_ms: 10_000, http_received_at: 10_000 }));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(req).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(ps);
    expect(Date.now()).toBe(90_000);
  });

  it("按 15/30/60/60s 退避并累加用量，恢复即重置退避；非 429 网络错误不改额度、内容错误计成功", async () => {
    const started: number[] = [];
    const req = vi.fn(async () => {
      started.push(Date.now());
      return response({ timeout: started.length <= 4, input_tokens: 2 });
    });
    const { session, state } = setup(req);
    const p = session.request(body(), new AbortController().signal);
    for (const step of [15_000, 30_000, 60_000, 60_000]) await vi.advanceTimersByTimeAsync(step);
    expect(started).toEqual([0, 15_000, 45_000, 105_000, 165_000]);
    expect(await p).toMatchObject({ response_result: "ok", input_tokens: 10 });
    expect(state.mock.lastCall?.[0].request_recovery).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // 网络错误不降额度，内容错误视为网络已恢复并升额度
    const r2 = vi
      .fn<LLMClientPort["request"]>()
      .mockResolvedValueOnce(response({ timeout: true }))
      .mockResolvedValueOnce(
        response({ http_status: 401, request_error: log_error_from_message("认证") }),
      )
      .mockResolvedValueOnce(response({ response_error: log_error_from_message("截断") }))
      .mockResolvedValueOnce(response({ cancelled: true }));
    const s2 = setup(r2, "B", { concurrency_limit: 0, rpm_limit: 0 });
    const p2 = s2.session.request(body(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(s2.session.read_concurrency_limit()).toBe(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await p2).toHaveProperty("response_error");
    expect(s2.session.read_concurrency_limit()).toBe(5);
    await s2.session.request(body(), new AbortController().signal);
    expect(s2.session.read_concurrency_limit()).toBe(5);
  });

  it("同波并发失败单请求探测且失败才升档，收束期间若已有成功则免冷却直接恢复", async () => {
    const active = [deferred(), deferred(), deferred(), deferred(), deferred()];
    let count = 0;
    const { session, state } = setup(() =>
      count < active.length ? active[count++]!.promise : Promise.resolve(response()),
    );
    const ps = [1, 2, 3].map((id) =>
      session.request(body(String(id)), new AbortController().signal),
    );
    active[0]!.resolve(failure());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count).toBe(3);
    expect(state.mock.lastCall?.[0].request_recovery).toBeNull();
    active[1]!.resolve(failure());
    active[2]!.resolve(failure());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(count).toBe(4);
    expect(state.mock.lastCall?.[0].request_recovery).toEqual({ phase: "retrying" });
    active[3]!.resolve(failure());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count).toBe(5);
    active[4]!.resolve(response());
    expect((await Promise.all(ps)).every((r) => r.response_result === "ok")).toBe(true);

    // 同波另一请求成功时免等待直接恢复
    vi.setSystemTime(0);
    const f1 = deferred();
    const f2 = deferred();
    const req2 = vi
      .fn()
      .mockReturnValueOnce(f1.promise)
      .mockReturnValueOnce(f2.promise)
      .mockResolvedValue(response());
    const s2 = setup(req2, "C");
    const ps2 = [
      s2.session.request(body("1"), new AbortController().signal),
      s2.session.request(body("2"), new AbortController().signal),
    ];
    f1.resolve(failure());
    await vi.advanceTimersByTimeAsync(0);
    f2.resolve(response());
    expect((await Promise.all(ps2)).every((r) => r.response_result === "ok")).toBe(true);
    expect(Date.now()).toBe(0);
    expect(s2.state.mock.calls.every(([snap]) => snap.request_recovery === null)).toBe(true);
  });

  it("持续 429 退让至 1 且冷却中取消立即结算；账户通道耗尽后跨批次仍遵守冷却", async () => {
    const req = vi.fn(async () => failure());
    const { session, state } = setup(req, "A", { concurrency_limit: 0, rpm_limit: 0 });
    const ac = new AbortController();
    const p = session.request(body(), ac.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(105_000);
    expect(session.read_concurrency_limit()).toBe(1);
    expect(state.mock.lastCall?.[0].request_recovery).toEqual({
      phase: "waiting",
      retry_count: 3,
      retry_at: 165_000,
    });
    ac.abort();
    expect(await p).toMatchObject({ code: "runtime.cancelled" });
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(0);
    const pool = new BatchRequestPool(providers);
    const dispatch = vi.fn(async (id: string) => (id === "a" ? failure() : response()));
    const open = () =>
      pool.open_session({
        model: { provider: "antigravity" },
        dispatch,
        timeout_ms: 120_000,
        on_failure: vi.fn(),
        on_state: vi.fn(),
      });
    const s = open();
    const failed = s.request("a", new AbortController().signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(105_000);
    expect(await failed).toMatchObject({ code: "model.provider_failed" });
    s.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const next = open().request("b", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(58_999);
    expect(dispatch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).toMatchObject({ response_result: "ok" });
    pool.dispose();
  });

  it("在途取消透传 signal、共享 signal 取消排队项不回流、基础设施异常直接拒绝", async () => {
    const in_flight = deferred();
    let seen: AbortSignal | undefined;
    const { session } = setup(async (_b, sig) => {
      seen = sig;
      return in_flight.promise;
    });
    const ac = new AbortController();
    const p = session.request(body(), ac.signal);
    ac.abort();
    expect(seen?.aborted).toBe(true);
    in_flight.resolve(response({ cancelled: true }));
    expect(await p).toMatchObject({ cancelled: true });

    const req = vi.fn(async () => response());
    const s2 = setup(req, "Q", { concurrency_limit: 1, rpm_limit: 60 });
    await s2.session.request(body("1"), new AbortController().signal);
    const qac = new AbortController();
    const queued = ["2", "3"].map((id) =>
      s2.session.request(body(id), qac.signal).catch((e: unknown) => e),
    );
    vi.setSystemTime(1_000);
    qac.abort();
    expect(await Promise.all(queued)).toEqual([
      expect.objectContaining({ code: "runtime.cancelled" }),
      expect.objectContaining({ code: "runtime.cancelled" }),
    ]);
    expect(req).toHaveBeenCalledTimes(1);

    const err = new Error("infra");
    const s3 = setup(async () => {
      throw err;
    }, "I");
    await expect(s3.session.request(body(), new AbortController().signal)).rejects.toBe(err);
    expect(s3.failures).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("原生响应跨恢复保留载荷与累加用量，单项错误结束探测并继续后续项", async () => {
    const native = { id: "resp", status: "completed", output: [] };
    const dispatch = vi.fn(async (input: { input: string }) => ({
      input_tokens: 3,
      reasoning_tokens: 0,
      output_tokens: 1,
      cancelled: false,
      timeout: false,
      response: native,
      ...(input.input === "bad"
        ? { retryable: false, request_error: log_error_from_message("Invalid") }
        : {}),
    }));
    dispatch.mockResolvedValueOnce({
      input_tokens: 2,
      reasoning_tokens: 0,
      output_tokens: 0,
      cancelled: false,
      timeout: true,
      response: native,
    });
    const on_attempt = vi.fn();
    const session = new BatchRequestPool(providers).open_session({
      model: { api_key: "native", threshold: { concurrency_limit: 1, rpm_limit: 0 } },
      timeout_ms: 120_000,
      dispatch,
      is_item_failure: () => true,
      on_attempt,
      on_state: vi.fn(),
      on_failure: vi.fn(),
    });
    const failed = session.request({ input: "bad" }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await failed).toMatchObject({ input_tokens: 5, retryable: false });
    const good = session.request({ input: "good" }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await good).toMatchObject({ input_tokens: 3, response: native });
    expect(on_attempt).toHaveBeenCalledTimes(3);
  });
});
