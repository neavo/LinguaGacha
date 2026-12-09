import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError, to_log_error } from "../../../shared/error";
import { install_worker_threads_mock } from "../../../test/worker-port-harness";
import type { TranslationRequestPort } from "../protocol/translation-request";
import type { WorkUnitWorkerCommand } from "./work-unit-worker-protocol";

function mock_runner(
  run: ReturnType<typeof vi.fn>,
  on_client?: (client: TranslationRequestPort) => void,
) {
  vi.doMock("./runners/translation-runner", () => ({
    TranslationWorkUnitRunner: class {
      public execute_unit = run;
      public constructor(_root: string, client: TranslationRequestPort) {
        on_client?.(client);
      }
    },
  }));
}

describe("work-unit-worker-entry", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("node:worker_threads");
    vi.doUnmock("./runners/translation-runner");
  });

  it("execute 返回统一 envelope，cancel 仅中断匹配 id 的运行任务", async () => {
    const harness = install_worker_threads_mock<WorkUnitWorkerCommand>({
      builtinRoot: "E:/builtin",
    });
    const pending = Promise.withResolvers<unknown>();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ outcome: "completed" })
      .mockImplementationOnce((_unit: unknown, _signal: AbortSignal) => pending.promise);
    mock_runner(run);
    await import("./work-unit-worker-entry");

    harness.emit({ id: "w1", type: "execute", unit: { kind: "translation" } as never });
    await vi.waitFor(() => {
      expect(harness.postMessage).toHaveBeenCalledWith({
        type: "result",
        id: "w1",
        result: { ok: true, data: { outcome: "completed" } },
      });
    });

    harness.emit({ id: "w2", type: "execute", unit: { kind: "translation" } as never });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    harness.emit({ id: "w2", type: "cancel" });
    expect(run.mock.calls[1]![1].aborted).toBe(true);
    pending.resolve({ outcome: "stopped" });
    await vi.waitFor(() => {
      expect(harness.postMessage).toHaveBeenCalledWith({
        type: "result",
        id: "w2",
        result: { ok: true, data: { outcome: "stopped" } },
      });
    });
  });

  it("请求端口按 requestId 还原父线程响应、用量与 AppError 身份", async () => {
    const harness = install_worker_threads_mock<WorkUnitWorkerCommand>({
      builtinRoot: "E:/builtin",
    });
    let client!: TranslationRequestPort;
    mock_runner(vi.fn(), (c) => (client = c));
    await import("./work-unit-worker-entry");

    const body = {
      run_id: "run-1",
      work_unit_id: "unit-1",
      model: {},
      config_snapshot: {},
      messages: [{ role: "user" as const, content: "test" }],
    };
    const ok = client.request(body, new AbortController().signal);
    const posted = harness.postMessage.mock.calls[0]?.[0] as {
      type: string;
      requestId: string;
      body: unknown;
    };
    expect(posted).toMatchObject({ type: "llm_request", body });
    harness.emit({
      type: "llm_result",
      requestId: posted.requestId,
      result: {
        ok: true,
        data: {
          response_think: "",
          response_result: "译文",
          input_tokens: 1,
          reasoning_tokens: 0,
          output_tokens: 2,
          cancelled: false,
          timeout: false,
        },
      },
    });
    await expect(ok).resolves.toMatchObject({
      input_tokens: 1,
      output_tokens: 2,
      response_result: "译文",
    });

    const fail = client.request(body, new AbortController().signal);
    const fail_req = harness.postMessage.mock.calls[1]?.[0] as { requestId: string };
    harness.emit({
      type: "llm_result",
      requestId: fail_req.requestId,
      result: {
        ok: false,
        error: to_log_error(
          new AppError("model.provider_failed", { public_details: { status: 400 } }),
        ),
      },
    });
    await expect(fail).rejects.toMatchObject({
      code: "model.provider_failed",
      public_details: { status: 400 },
    });
  });
});
