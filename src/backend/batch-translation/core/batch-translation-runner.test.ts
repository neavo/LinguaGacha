import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BatchTaskSnapshot } from "../../../domain/batch-task";
import { create_item } from "../../../domain/item";
import type { JsonRecord, MutableJsonRecord } from "../../../domain/json";
import { normalize_model_config } from "../../../domain/model";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../../domain/project-settings";
import { AppError, log_error_from_message } from "../../../shared/error";
import { format_log_content_text, type LogAppendPayload } from "../../../shared/log";
import { read_text_quality_snapshot } from "../../../shared/text/text-processing";
import { providers } from "../../../test/model-provider-fixture";
import { create_pi_model_catalog_fixture } from "../../../test/pi-model-catalog-fixture";
import { BatchRequestPool } from "../../batch-task/batch-request-pool";
import { BatchTaskCompletionError, BatchTaskRuntime } from "../../batch-task/batch-task-runtime";
import { ProjectCache } from "../../cache/project-cache";
import { ProjectDatabase } from "../../database/database-operations";
import { LLMClient } from "../../llm/llm-client";
import { LogWriter } from "../../log/log-manager";
import { get_section_revision } from "../../project/project-data-reader";
import { ProjectWriteStore } from "../../project/project-write-store";
import { ProjectOperationGate } from "../../runtime-operation-gate";
import type { ComputeWorkerClient } from "../../worker/compute-worker-client";
import { BatchTranslationProjectStore } from "../batch-translation-project-store";
import { TranslationPlanner } from "../planning/translation-planner";
import type { WorkUnitExecutionResult, WorkUnitExecutor } from "../protocol/work-unit";
import { TranslationWorkerPool } from "../work-unit/translation-worker-pool";
import {
  BatchTranslationRunner,
  type BatchTranslationRunCommand,
  type BatchTranslationRunContext,
  type BatchTranslationRunnerOptions,
} from "./batch-translation-runner";
import { TASK_PIPELINE_COMMIT_INTERVAL_MS } from "./translation-pipeline";

const api_mocks = vi.hoisted(() => ({ stream: vi.fn<ProviderStreams["stream"]>() }));
const discard_logs: Pick<LogWriter, "append"> = { append: () => {} };
vi.mock("@earendil-works/pi-ai/api/openai-completions.lazy", () => ({
  openAICompletionsApi: () => ({ stream: api_mocks.stream, streamSimple: api_mocks.stream }),
}));

let shared_template_root = "";
beforeAll(() => {
  shared_template_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-bt-runner-tpl-"));
  const tpl = path.join(shared_template_root, "translation_prompt", "template", "zh");
  const preset = path.join(shared_template_root, "translation_prompt", "preset");
  fs.mkdirSync(tpl, { recursive: true });
  fs.mkdirSync(preset, { recursive: true });
  fs.writeFileSync(path.join(preset, "中文.txt"), "翻译正文 {target_language}", "utf-8");
  fs.writeFileSync(path.join(tpl, "prefix.txt"), "翻译前缀", "utf-8");
  fs.writeFileSync(path.join(tpl, "thinking.txt"), "翻译思考", "utf-8");
  fs.writeFileSync(path.join(tpl, "suffix.txt"), "翻译后缀", "utf-8");
});

afterAll(() => {
  if (shared_template_root) fs.rmSync(shared_template_root, { force: true, recursive: true });
});

function item(id = 1, file_path = "demo.txt", src = "原文"): MutableJsonRecord {
  return { id, src, dst: "", status: "NONE", file_path };
}

function worker_result(
  items: MutableJsonRecord[],
  input_tokens = 1,
  output_tokens = 1,
): WorkUnitExecutionResult {
  return {
    unit_id: "unit-1",
    kind: "translation",
    outcome: items.some((i) => i["status"] === "PROCESSED") ? "success" : "failed",
    metrics: { input_tokens, reasoning_tokens: 0, output_tokens },
    output: { kind: "translation", items },
    logs: [],
  };
}

function run_context(
  concurrency_limit = 1,
  input_token_limit = 512,
  settings: JsonRecord = {},
  model_overrides: JsonRecord = {},
): BatchTranslationRunContext {
  return {
    config_snapshot: build_project_execution_settings(
      settings,
      read_project_language_settings(settings),
    ),
    model: normalize_model_config(
      {
        id: "model-1",
        provider_name: "Test Provider",
        threshold: { concurrency_limit, input_token_limit },
        ...model_overrides,
      },
      "model-1",
    ),
  };
}

function planner(tokens = 1) {
  return new TranslationPlanner({
    planningWorkerPool: { count_items: async (texts) => texts.map(() => tokens) },
  });
}

function task_store(overrides: Partial<BatchTranslationRunnerOptions["taskStore"]> = {}) {
  return {
    build_quality_snapshot: () => read_text_quality_snapshot({}),
    commit_translation_batch: async () => ({ changed_item_ids: [], section_revisions: {} }),
    get_translation_items: () => [],
    ...overrides,
  };
}

const unused_llm: BatchTranslationRunnerOptions["llmClient"] = {
  request: async () => {
    throw new Error("unexpected LLM request");
  },
};
const unused_executor: WorkUnitExecutor = {
  execute_unit: async () => {
    throw new Error("unexpected execute_unit");
  },
};

async function create_db_harness(seed_items: ReturnType<typeof create_item>[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-bt-db-"));
  const project_path = path.join(dir, "task.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(project_path, (w) => w.set_items(project_path, seed_items));
  const runtime = new BatchTaskRuntime(project_path, new ProjectOperationGate());
  const cache = new ProjectCache({
    projectPath: project_path,
    database,
    logManager: null,
    workerClient: { run: vi.fn(), dispose: vi.fn() } as unknown as ComputeWorkerClient,
  });
  await cache.refresh();
  const publish = vi.fn(() => null);
  const store = new BatchTranslationProjectStore(
    project_path,
    cache,
    new ProjectWriteStore(database, vi.fn(), publish),
  );
  return {
    project_path,
    database,
    runtime,
    publish,
    store,
    cleanup: async () => {
      await runtime.dispose();
      await database.close();
      fs.rmSync(dir, { force: true, recursive: true });
    },
  };
}

describe("BatchTranslationRunner", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    api_mocks.stream.mockReset();
  });

  it("准备失败与零目标分别保留未知和零统计，并打印主提示词且零请求省略接入点", async () => {
    for (const preparation_failed of [true, false]) {
      const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
      const endpoints: NonNullable<BatchTaskSnapshot["endpoint"]>[] = [];
      runtime.subscribe((_s, [snap]) => {
        if (snap?.endpoint) endpoints.push(snap.endpoint);
      });
      const logs: string[] = [];
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        llmClient: unused_llm,
        builtinRoot: shared_template_root,
        taskStore: task_store({
          get_translation_items: () => {
            if (preparation_failed) throw new Error("preparation failed");
            return [];
          },
        }),
        taskRuntime: runtime,
        executorClient: unused_executor,
        taskPlanner: planner(),
      });
      const handle = runtime.begin_standalone("translate");
      await runtime.execute(handle, () =>
        runner.run(
          handle,
          { operation: "translate", item_statuses: ["NONE"] },
          run_context(1, 512, { prompt_enhancement_enable: false }),
          { append: ({ content }) => logs.push(format_log_content_text(content)) },
        ),
      );
      const settled = await handle.completion.then(
        (result) => ({ result, error: undefined }),
        (error: BatchTaskCompletionError) => ({ result: error.result, error }),
      );
      expect(runtime.build_snapshot().last_translation?.status).toBe(
        preparation_failed ? "error" : "done",
      );
      if (preparation_failed) {
        expect(settled.error?.cause).toMatchObject({ message: "preparation failed" });
        expect(settled.result.progress).toBeNull();
      } else {
        expect(settled.result.progress).toMatchObject({ total: 0, succeeded: 0, failed: 0 });
        expect(endpoints).toEqual([]);
        expect(logs.join("\n")).toContain("翻译前缀\n翻译正文 中文\n\n翻译后缀");
        expect(logs.join("\n")).not.toContain("翻译思考");
      }
      await runtime.dispose();
    }
  });

  it("前后文贯通规划与请求，仅目标条目写回且上报实际接入点", async () => {
    const pool = new TranslationWorkerPool({
      builtinRoot: shared_template_root,
      execution: { kind: "in_process" },
    });
    const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
    const endpoints: NonNullable<BatchTaskSnapshot["endpoint"]>[] = [];
    runtime.subscribe((_s, [snap]) => {
      if (snap?.endpoint) endpoints.push(snap.endpoint);
    });
    const items = [1, 2, 3].map((id) => item(id, "demo.txt", `原文${id}。`));
    const original = structuredClone(items);
    const committed: MutableJsonRecord[] = [];
    const request: BatchTranslationRunnerOptions["llmClient"]["request"] = vi.fn(
      async (body, _sig, report) => {
        report?.({ model_id: "effective-translation", thinking_level: "LOW" });
        const prompt = String(body.messages[1]?.content);
        expect(prompt).toContain("原文1。");
        expect(prompt).toContain("原文3。");
        expect(prompt.split("```jsonline")[1]).toBe('\n{"id":0,"text":"原文2。"}\n```');
        return {
          response_result: '{"id":0,"text":"译文2。"}',
          response_think: "",
          input_tokens: 1,
          reasoning_tokens: 0,
          output_tokens: 1,
          cancelled: false,
          timeout: false,
        };
      },
    );
    try {
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        llmClient: { request },
        builtinRoot: shared_template_root,
        taskRuntime: runtime,
        executorClient: pool,
        taskPlanner: planner(),
        taskStore: task_store({
          get_translation_items: () => items,
          commit_translation_batch: async (updated) => {
            committed.push(...updated);
            return { changed_item_ids: [], section_revisions: {} };
          },
        }),
      });
      const handle = runtime.begin_standalone("translate");
      await runtime.execute(handle, () =>
        runner.run(
          handle,
          { operation: "translate", item_ids: [2], item_statuses: ["NONE"] },
          run_context(1, 512, { preceding_lines_threshold: 1, following_lines_threshold: 1 }),
          discard_logs,
        ),
      );
      await handle.completion;
      expect(endpoints[0]).toMatchObject({
        id: "model-1",
        provider_name: "Test Provider",
        model_id: "effective-translation",
        thinking_level: "LOW",
      });
      expect(committed.map((i) => [i.id, i.dst])).toEqual([[2, "译文2。"]]);
      expect(items).toEqual(original);
    } finally {
      await runtime.dispose();
      await pool.dispose();
    }
  });

  it("混合成功与耗尽保留原条目且零用量可结算；提交失败按是否已落盘结算计数，基础设施异常不切分", async () => {
    const originals = (
      ["NONE", "PROCESSED", "EXCLUDED", "RULE_SKIPPED", "LANGUAGE_SKIPPED", "PROCESSED"] as const
    ).map((status, i) =>
      create_item({
        id: i + 1,
        src: `原文${i}`,
        dst: "旧正文",
        name_src: "原名",
        name_dst: "旧姓名",
        status,
        file_path: "demo.txt",
        row: i,
      }),
    );
    const db = await create_db_harness(originals);
    try {
      const execute_unit = vi.fn<WorkUnitExecutor["execute_unit"]>(async (unit) =>
        worker_result(
          unit.payload.items.map((row) =>
            row.item_id === 6
              ? { ...row, status: "PROCESSED" }
              : { ...row, status: "NONE", dst: "失败草稿" },
          ),
          0,
          0,
        ),
      );
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        builtinRoot: shared_template_root,
        taskStore: db.store,
        taskRuntime: db.runtime,
        llmClient: unused_llm,
        executorClient: { execute_unit },
        taskPlanner: planner(),
      });
      const h = db.runtime.begin_standalone("retranslate");
      await db.runtime.execute(h, () =>
        runner.run(
          h,
          { operation: "retranslate", item_ids: originals.map((i) => i.id!) },
          run_context(),
          discard_logs,
        ),
      );
      expect(await h.completion).toMatchObject({
        status: "done",
        progress: { total: 6, succeeded: 1, failed: 5, input_tokens: 0 },
      });
      expect(await db.database.get_all_items(db.project_path)).toEqual(originals);
      expect(db.publish).not.toHaveBeenCalled();
    } finally {
      await db.cleanup();
    }

    // 提交失败按 committed_sync_failed 区分是否结算成功/耗尽
    for (const committed of [false, true]) {
      const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
      const failure = committed
        ? new AppError("data.committed_sync_failed")
        : new Error("tx failed");
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        builtinRoot: shared_template_root,
        taskRuntime: runtime,
        taskStore: task_store({
          get_translation_items: () => [item(1), item(2)],
          commit_translation_batch: async () => {
            throw failure;
          },
        }),
        llmClient: unused_llm,
        executorClient: {
          execute_unit: async (unit) =>
            worker_result(
              unit.payload.items.map((r) => ({ ...r, status: r.id === 1 ? "PROCESSED" : "NONE" })),
              0,
              0,
            ),
        },
        taskPlanner: planner(),
      });
      const h = runtime.begin_standalone();
      await runtime.execute(h, () =>
        runner.run(
          h,
          { operation: "translate", item_statuses: ["NONE"] },
          run_context(),
          discard_logs,
        ),
      );
      await expect(h.completion).rejects.toMatchObject({
        cause: failure,
        result: {
          status: "error",
          progress: { total: 2, succeeded: committed ? 1 : 0, failed: committed ? 1 : 0 },
        },
      });
      await runtime.dispose();
    }

    // worker 基础设施故障直接失败不切分
    const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
    const exec = vi.fn(async () => {
      throw new AppError("worker.failed");
    });
    const runner = new BatchTranslationRunner({
      requestPool: new BatchRequestPool(providers),
      builtinRoot: shared_template_root,
      taskRuntime: runtime,
      taskStore: task_store({ get_translation_items: () => [item(1)] }),
      llmClient: unused_llm,
      executorClient: { execute_unit: exec },
      taskPlanner: planner(),
    });
    const h = runtime.begin_standalone();
    await runtime.execute(h, () =>
      runner.run(
        h,
        { operation: "translate", item_statuses: ["NONE"] },
        run_context(),
        discard_logs,
      ),
    );
    await expect(h.completion).rejects.toMatchObject({ result: { status: "error" } });
    expect(exec).toHaveBeenCalledTimes(1);
    await runtime.dispose();
  });

  it.each(["translate", "retranslate"] as const)(
    "%s 在仅用量结算期间不写库不推修订，重试同值仍完成目标",
    async (operation) => {
      const retranslate = operation === "retranslate";
      const db = await create_db_harness([
        create_item({
          id: 1,
          src: "こんにちは",
          dst: retranslate ? "你好" : "",
          status: retranslate ? "PROCESSED" : "NONE",
          file_path: "demo.txt",
        }),
      ]);
      const original = await db.database.get_all_items(db.project_path);
      const pool = new TranslationWorkerPool({
        builtinRoot: shared_template_root,
        execution: { kind: "in_process" },
      });
      const retry_started = Promise.withResolvers<void>();
      const retry_release = Promise.withResolvers<void>();
      let attempts = 0;
      try {
        vi.useFakeTimers();
        const runner = new BatchTranslationRunner({
          requestPool: new BatchRequestPool(providers),
          builtinRoot: shared_template_root,
          taskStore: db.store,
          taskRuntime: db.runtime,
          executorClient: pool,
          taskPlanner: planner(),
          llmClient: {
            request: async () => {
              const first = ++attempts === 1;
              if (!first) {
                retry_started.resolve();
                await retry_release.promise;
              }
              return {
                response_think: "",
                response_result: first ? "无效响应" : '{"id":0,"text":"你好"}',
                input_tokens: first ? 10 : 20,
                reasoning_tokens: 0,
                output_tokens: first ? 5 : 7,
                cancelled: false,
                timeout: false,
              };
            },
          },
        });
        const command: BatchTranslationRunCommand = retranslate
          ? { operation: "retranslate", item_ids: [1] }
          : { operation: "translate", item_statuses: ["NONE"] };
        const h = db.runtime.begin_standalone(command.operation);
        await db.runtime.execute(h, () => runner.run(h, command, run_context(4), discard_logs));
        await retry_started.promise;
        await vi.advanceTimersByTimeAsync(TASK_PIPELINE_COMMIT_INTERVAL_MS);

        expect(db.runtime.build_snapshot().activity?.usage).toMatchObject({
          input_tokens: 10,
          output_tokens: 5,
        });
        expect(await db.database.get_all_items(db.project_path)).toEqual(original);
        expect(db.publish).not.toHaveBeenCalled();
        expect(get_section_revision(await db.database.get_all_meta(db.project_path), "items")).toBe(
          0,
        );

        retry_release.resolve();
        expect(await h.completion).toMatchObject({
          status: "done",
          progress: { succeeded: 1, input_tokens: 30, output_tokens: 12 },
        });
        expect(attempts).toBe(2);
        expect(db.publish).toHaveBeenCalledTimes(retranslate ? 0 : 1);
      } finally {
        retry_release.resolve();
        await pool.dispose();
        await db.cleanup();
      }
    },
  );

  it.each(["recover", "stop"] as const)(
    "持续网络故障期间保留原条目，随后 %s 正确收尾并清空定时器",
    async (action) => {
      vi.useFakeTimers();
      const pool = new TranslationWorkerPool({
        builtinRoot: shared_template_root,
        execution: { kind: "in_process" },
      });
      const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
      const committed: MutableJsonRecord[] = [];
      const items = [
        item(1),
        item(2, "demo.txt", ""),
        { ...item(3, "next.txt"), status: "PROCESSED", dst: "已有译文" },
        { ...item(4, "last.txt"), status: "NONE", dst: "失败译文" },
      ];
      const original = structuredClone(items);
      const first_req = Promise.withResolvers<void>();
      let recovered = false;
      const request = vi.fn(async () => {
        first_req.resolve();
        return {
          response_result: recovered ? '{"id":0,"text":"译文"}' : "",
          response_think: "",
          input_tokens: 1,
          reasoning_tokens: 0,
          output_tokens: 0,
          cancelled: false,
          timeout: false,
          ...(recovered ? {} : { request_error: log_error_from_message("网络故障") }),
        };
      });
      const append = vi.fn<(r: LogAppendPayload) => void>();
      try {
        const runner = new BatchTranslationRunner({
          requestPool: new BatchRequestPool(providers),
          llmClient: { request },
          builtinRoot: shared_template_root,
          taskRuntime: runtime,
          executorClient: pool,
          taskPlanner: planner(),
          taskStore: task_store({
            get_translation_items: () => items,
            commit_translation_batch: async (rows) => {
              committed.push(...rows);
              return { changed_item_ids: [], section_revisions: {} };
            },
          }),
        });
        const h = runtime.begin_standalone("retranslate");
        const scope = { run_id: h.run_id };
        await runtime.execute(h, () =>
          runner.run(
            h,
            { operation: "retranslate", item_ids: [1, 2, 3, 4] },
            run_context(1, 512, {}, { api_key: "A" }),
            new LogWriter(append).scope(scope),
          ),
        );
        await first_req.promise;
        await vi.advanceTimersByTimeAsync(100_000);
        expect(request).toHaveBeenCalledTimes(3);
        expect(committed).toEqual([]);
        expect(runtime.build_snapshot().tasks[0]?.request_recovery).toMatchObject({
          retry_count: 2,
        });
        expect(append).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", scope }));

        if (action === "recover") {
          recovered = true;
          await vi.advanceTimersByTimeAsync(10_000);
        } else {
          await runtime.request_stop([h.run_id]);
        }
        const done = await h.completion;
        expect(done.status).toBe(action === "recover" ? "done" : "stopped");
        if (action === "recover") {
          expect(committed.map((i) => [i.id, i.status])).toEqual([
            [1, "PROCESSED"],
            [2, "PROCESSED"],
            [3, "PROCESSED"],
            [4, "PROCESSED"],
          ]);
        } else {
          expect(committed).toEqual([]);
        }
        expect(items).toEqual(original);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await runtime.dispose();
        await pool.dispose();
      }
    },
  );

  it("内容拒绝有限耗尽后继续提交后续单元，且不触发供应商网络恢复等待", async () => {
    const pool = new TranslationWorkerPool({
      builtinRoot: shared_template_root,
      execution: { kind: "in_process" },
    });
    const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
    const recoveries: unknown[] = [];
    runtime.subscribe((_s, [snap]) => {
      if (snap?.request_recovery) recoveries.push(snap.request_recovery);
    });
    const committed: MutableJsonRecord[] = [];
    api_mocks.stream.mockImplementation((model, ctx) => {
      const refused = JSON.stringify(ctx.messages).includes("拒绝原文");
      const msg: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [{ type: "text", text: '{"id":0,"text":"有效译文"}' }],
        stopReason: refused ? "error" : "stop",
        rawStopReason: refused ? "content_filter" : "stop",
        ...(refused ? { errorMessage: "Provider finish_reason: content_filter" } : {}),
        timestamp: 0,
        usage: {
          input: 4,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 9,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = createAssistantMessageEventStream();
      stream.push(
        refused
          ? { type: "error", reason: "error", error: msg }
          : { type: "done", reason: "stop", message: msg },
      );
      return stream;
    });
    try {
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        builtinRoot: shared_template_root,
        taskRuntime: runtime,
        executorClient: pool,
        taskPlanner: planner(),
        llmClient: new LLMClient({
          providers,
          userAgent: "LinguaGacha/test",
          catalog: create_pi_model_catalog_fixture([]),
        }),
        taskStore: task_store({
          get_translation_items: () => [
            item(1, "first.txt", "拒绝原文"),
            item(2, "next.txt", "正常原文"),
          ],
          commit_translation_batch: async (rows) => {
            committed.push(...rows);
            return { changed_item_ids: rows.map((r) => Number(r.id)), section_revisions: {} };
          },
        }),
      });
      const h = runtime.begin_standalone("translate");
      await runtime.execute(h, () =>
        runner.run(
          h,
          { operation: "translate", item_statuses: ["NONE"] },
          run_context(
            1,
            512,
            { preceding_lines_threshold: 0, following_lines_threshold: 0 },
            { protocol: "openai-completions", model_id: "gpt-5-mini", api_key: "key" },
          ),
          discard_logs,
        ),
      );
      expect(await h.completion).toMatchObject({
        status: "done",
        progress: { total: 2, succeeded: 1, failed: 1 },
      });
      expect(recoveries).toEqual([]);
      expect(committed).toMatchObject([{ id: 2, dst: "有效译文", status: "PROCESSED" }]);
    } finally {
      await runtime.dispose();
      await pool.dispose();
    }
  });

  it("SakuraLLM 批量响应无法对应时自动缩段重试，单条换行变化仍可写回", async () => {
    const pool = new TranslationWorkerPool({
      builtinRoot: shared_template_root,
      execution: { kind: "in_process" },
    });
    const runtime = new BatchTaskRuntime("", new ProjectOperationGate());
    const committed: MutableJsonRecord[] = [];
    const prompts: string[] = [];
    const responses = ["无法对应的合并译文", "甲的完整译文", "乙的译文"];
    try {
      const runner = new BatchTranslationRunner({
        requestPool: new BatchRequestPool(providers),
        builtinRoot: shared_template_root,
        taskRuntime: runtime,
        executorClient: pool,
        taskPlanner: planner(16),
        taskStore: task_store({
          get_translation_items: () => [item(1, "demo.txt", "甲\n续行"), item(2, "demo.txt", "乙")],
          commit_translation_batch: async (rows) => {
            committed.push(...rows);
            return { changed_item_ids: rows.map((r) => Number(r.id)), section_revisions: {} };
          },
        }),
        llmClient: {
          request: async (body) => {
            const response_result = responses[prompts.length] ?? "";
            prompts.push(body.messages[0]?.content as string);
            return {
              response_think: "",
              response_result,
              input_tokens: 1,
              reasoning_tokens: 0,
              output_tokens: 1,
              cancelled: false,
              timeout: false,
            };
          },
        },
      });
      const h = runtime.begin_standalone("translate");
      await runtime.execute(h, () =>
        runner.run(
          h,
          { operation: "translate", item_statuses: ["NONE"] },
          run_context(
            1,
            32,
            { source_language: "JA", target_language: "ZH" },
            { provider: "sakura", protocol: "openai-responses" },
          ),
          discard_logs,
        ),
      );
      expect(await h.completion).toMatchObject({ status: "done", progress: { failed: 0 } });
      expect(prompts).toEqual([
        expect.stringMatching(/\n甲\n续行\n乙$/u),
        expect.stringMatching(/\n甲\n续行$/u),
        expect.stringMatching(/\n乙$/u),
      ]);
      expect(committed).toMatchObject([
        { id: 1, dst: "甲的完整译文", status: "PROCESSED" },
        { id: 2, dst: "乙的译文", status: "PROCESSED" },
      ]);
    } finally {
      await runtime.dispose();
      await pool.dispose();
    }
  });
});
