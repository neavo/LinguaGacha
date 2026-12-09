import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalize_model_config } from "../../../domain/model";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../../domain/project-settings";
import { AppError } from "../../../shared/error";
import { read_text_quality_snapshot } from "../../../shared/text/text-processing";
import { TranslationWorkerPool } from "./translation-worker-pool";

const cleanup_roots: string[] = [];
const builtin_root = path.resolve(process.cwd(), "builtin");

function create_unit(unit_id: string, settings: Record<string, unknown> = {}) {
  const merged = { app_language: "ZH", source_language: "JA", target_language: "ZH", ...settings };
  return {
    run_id: "run-1",
    unit_id,
    kind: "translation" as const,
    model: normalize_model_config({}, "test"),
    config_snapshot: build_project_execution_settings(
      merged,
      read_project_language_settings(merged),
    ),
    quality_snapshot: read_text_quality_snapshot({}),
    payload: {
      items: [{ id: 1, src: "こんにちは", dst: "", status: "NONE", text_type: "TXT" }],
      precedings: [],
      followings: [],
    },
  };
}

async function create_temp_root(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "lg-pool-"));
  cleanup_roots.push(root);
  return root;
}

describe("TranslationWorkerPool", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      cleanup_roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
    );
  });

  it("in_process 模式执行翻译、透传 AppError，释放时中止在途请求并拒绝后续提交", async () => {
    const pool = new TranslationWorkerPool({
      builtinRoot: builtin_root,
      execution: { kind: "in_process" },
    });
    const ok = await pool.execute_unit(create_unit("unit-ok"), new AbortController().signal, {
      request: vi.fn().mockResolvedValue({
        response_think: "",
        response_result: '{"id":0,"text":"你好"}',
        input_tokens: 1,
        reasoning_tokens: 0,
        output_tokens: 2,
        cancelled: false,
        timeout: false,
      }),
    });
    expect(ok.output.items).toEqual([
      { id: 1, src: "こんにちは", dst: "你好", status: "PROCESSED", text_type: "TXT" },
    ]);

    await expect(
      pool.execute_unit(create_unit("unit-err"), new AbortController().signal, {
        request: vi.fn(async () => {
          throw new AppError("model.provider_failed", {
            message: "unsupported",
            public_details: { status: 400 },
          });
        }),
      }),
    ).rejects.toMatchObject({
      code: "model.provider_failed",
      message: "unsupported",
      public_details: { status: 400 },
    });

    const started = Promise.withResolvers<void>();
    let in_flight_signal: AbortSignal | undefined;
    const pending = pool.execute_unit(create_unit("unit-dispose"), new AbortController().signal, {
      request: async (_body, signal) => {
        in_flight_signal = signal;
        started.resolve();
        return await new Promise<never>((_r, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    await started.promise;
    await pool.dispose();
    expect(in_flight_signal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "runtime.disposed" });
    await expect(
      pool.execute_unit(create_unit("unit-after"), new AbortController().signal, {
        request: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "runtime.disposed" });
  });

  it("worker_threads 模式经显式入口 URL 代理父线程 LLM 请求", async () => {
    const root = await create_temp_root();
    const worker_path = path.join(root, "worker.mjs");
    await writeFile(
      worker_path,
      `import { parentPort } from "node:worker_threads";
const executions = new Map();
parentPort?.on("message", (msg) => {
  if (msg.type === "execute") {
    const requestId = "llm-" + msg.id;
    executions.set(requestId, msg);
    parentPort?.postMessage({
      type: "llm_request",
      requestId,
      body: { run_id: msg.unit.run_id, work_unit_id: msg.unit.unit_id, model: msg.unit.model, config_snapshot: msg.unit.config_snapshot, messages: [{ role: "user", content: "test" }] },
    });
  } else if (msg.type === "llm_result") {
    const ex = executions.get(msg.requestId);
    parentPort?.postMessage({
      type: "result",
      id: ex.id,
      result: { ok: true, data: { unit_id: ex.unit.unit_id, kind: "translation", outcome: "success", metrics: { input_tokens: msg.result.data.input_tokens, reasoning_tokens: 0, output_tokens: msg.result.data.output_tokens }, output: { kind: "translation", items: [] }, logs: [] } },
    });
  }
});`,
      "utf-8",
    );
    const entry = pathToFileURL(worker_path);
    const llm_request = vi.fn().mockResolvedValue({
      response_think: "",
      response_result: "result",
      input_tokens: 3,
      reasoning_tokens: 0,
      output_tokens: 4,
      cancelled: false,
      timeout: false,
    });
    const pool = new TranslationWorkerPool({
      builtinRoot: root,
      workerCount: 1,
      execution: {
        kind: "worker_threads",
        workUnitWorkerEntryUrl: entry,
        planningWorkerEntryUrl: entry,
        gamePrepareWorkerEntryUrl: new URL("file:///unused.js"),
        computeWorkerEntryUrl: entry,
      },
    });
    try {
      await expect(
        pool.execute_unit(
          create_unit("worker-unit", { source_language: "EN", target_language: "KO" }),
          new AbortController().signal,
          { request: llm_request },
        ),
      ).resolves.toMatchObject({
        unit_id: "worker-unit",
        outcome: "success",
        metrics: { input_tokens: 3, output_tokens: 4 },
      });
      expect(llm_request).toHaveBeenCalledWith(
        expect.objectContaining({
          run_id: "run-1",
          work_unit_id: "worker-unit",
          config_snapshot: expect.objectContaining({
            source_language: "EN",
            target_language: "KO",
          }),
        }),
        expect.any(AbortSignal),
      );
    } finally {
      await pool.dispose();
    }
  });

  it("worker 崩溃中止在途父线程请求并保留诊断上下文", async () => {
    const root = await create_temp_root();
    const worker_path = path.join(root, "crash.mjs");
    const request_started = new BroadcastChannel(root);
    await writeFile(
      worker_path,
      `import { parentPort } from "node:worker_threads";
new BroadcastChannel(${JSON.stringify(root)}).onmessage = () => { throw new Error("worker crashed"); };
parentPort.on("message", (msg) => {
  if (msg.type === "execute") parentPort.postMessage({ type: "llm_request", requestId: "req", body: { run_id: msg.unit.run_id, work_unit_id: msg.unit.unit_id, model: msg.unit.model, config_snapshot: msg.unit.config_snapshot, messages: [] } });
});`,
      "utf-8",
    );
    const entry = pathToFileURL(worker_path);
    const pool = new TranslationWorkerPool({
      builtinRoot: root,
      workerCount: 1,
      execution: {
        kind: "worker_threads",
        workUnitWorkerEntryUrl: entry,
        planningWorkerEntryUrl: entry,
        gamePrepareWorkerEntryUrl: new URL("file:///unused.js"),
        computeWorkerEntryUrl: entry,
      },
    });
    let aborted = false;
    const finished = Promise.withResolvers<void>();
    try {
      await expect(
        pool.execute_unit(create_unit("crash"), new AbortController().signal, {
          request: async (_body, signal) => {
            request_started.postMessage(null);
            try {
              return await new Promise<never>((_r, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    aborted = true;
                    reject(signal.reason);
                  },
                  { once: true },
                );
              });
            } finally {
              finished.resolve();
            }
          },
        }),
      ).rejects.toMatchObject({
        code: "worker.failed",
        diagnostic_context: { failure: { message: "worker crashed" } },
      });
      await finished.promise;
      expect(aborted).toBe(true);
    } finally {
      request_started.close();
      await pool.dispose();
    }
  });
});
