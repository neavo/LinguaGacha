import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { BatchTranslationSelection } from "../../domain/batch-translation";
import type { BatchTaskSnapshot } from "../../domain/batch-task";
import { create_item } from "../../domain/item";
import type { JsonRecord } from "../../domain/json";
import { normalize_model_config } from "../../domain/model";
import { DEFAULT_PROJECT_SETTINGS } from "../../domain/project-settings";
import type { LogAppendPayload, LogFileRecord } from "../../shared/log";
import { providers } from "../../test/model-provider-fixture";
import { BatchRequestPool } from "../batch-task/batch-request-pool";
import { BatchTaskRuntime } from "../batch-task/batch-task-runtime";
import { ProjectCache } from "../cache/project-cache";
import { ProjectDatabase } from "../database/database-operations";
import { LogManager, LogWriter } from "../log/log-manager";
import { ProjectDataReader } from "../project/project-data-reader";
import { project_agent_workspace_item } from "../project/agent-workspace-write";
import { ProjectWriteStore } from "../project/project-write-store";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { BatchTranslationProjectStore } from "./batch-translation-project-store";
import { BatchTranslationService } from "./batch-translation-service";
import { BatchTranslationRunner } from "./core/batch-translation-runner";
import type { WorkUnitExecutor } from "./protocol/work-unit";

const PROJECT_PATH = "E:/Project/test.lg";

/** 使用真实的工程占用和批次生命周期，由用例控制翻译执行器的完成时机。 */
function setup(project_path = PROJECT_PATH, log?: LogWriter) {
  const gate = new ProjectOperationGate();
  const runtime = new BatchTaskRuntime(project_path, gate);
  const run = vi.fn<BatchTranslationRunner["run"]>(async () => "done");
  const append = vi.fn<(record: LogAppendPayload) => void>();
  const service = new BatchTranslationService(
    { run },
    runtime,
    {
      read_setting: () => ({
        providers: [
          {
            id: "prov-1",
            provider: "custom",
            name: "Fixture",
            protocol: "openai-completions",
            api_url: "https://example.test",
            api_key: "key",
            models: [
              { id: "main", model_id: "main-model" },
              { id: "translation", model_id: "translation-model" },
            ],
          },
        ],
        model_selection: { agent: "main", agent_batch_translation: "translation" },
      }),
    },
    { readBlock: () => DEFAULT_PROJECT_SETTINGS },
    (log ?? new LogWriter(append)).scope({ project_path }),
    providers,
  );
  return { service, runtime, gate, run, append };
}

/** 构造带真实数据库与缓存的端到端翻译服务，供目标发布与历史数据保全共用。 */
async function create_db_service(
  project_path: string,
  seed: (database: ProjectDatabase) => Promise<void>,
) {
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(project_path);
  await seed(database);
  const gate = new ProjectOperationGate();
  const runtime = new BatchTaskRuntime(project_path, gate);
  const cache = new ProjectCache({
    projectPath: project_path,
    database,
    logManager: { warning: vi.fn(), error: vi.fn() } as never,
    workerClient: { run: async () => ({}) } as never,
  });
  const writes = new ProjectWriteStore(database, vi.fn(), () => null);
  const execute_unit = vi.fn<WorkUnitExecutor["execute_unit"]>(async (unit) => ({
    unit_id: unit.unit_id,
    kind: "translation",
    outcome: "success",
    metrics: { input_tokens: 4, reasoning_tokens: 1, output_tokens: 2 },
    output: {
      kind: "translation",
      items: unit.payload.items.map((item) => ({ ...item, dst: "新译文", status: "PROCESSED" })),
    },
    logs: [],
  }));
  const runner = new BatchTranslationRunner({
    requestPool: new BatchRequestPool(providers),
    builtinRoot: path.join(process.cwd(), "builtin"),
    taskStore: new BatchTranslationProjectStore(project_path, cache, writes),
    taskRuntime: runtime,
    executorClient: { execute_unit },
    llmClient: {
      request: async () => {
        throw new Error("Unexpected LLM request");
      },
    },
  });
  const service = new BatchTranslationService(
    runner,
    runtime,
    {
      read_setting: () => ({
        model_selection: { agent: "fake" },
        providers: [
          {
            id: "prov-fake",
            provider: "custom",
            name: "Fake",
            protocol: "openai-completions",
            api_url: "https://example.test",
            api_key: "key",
            models: [{ id: "fake", model_id: "fake-model", threshold: { concurrency_limit: 1 } }],
          },
        ],
      }),
    },
    cache.settings,
    new LogWriter(() => {}),
    providers,
  );
  return {
    database,
    gate,
    runtime,
    cache,
    execute_unit,
    service,
    dispose: async () => {
      await runtime.dispose();
      await database.close();
    },
  };
}

describe("BatchTranslationService", () => {
  it("工作台与重翻入口规范化命令、尊重写入互斥并按参数边界拒绝非法请求", async () => {
    const { service, runtime, gate, run } = setup();
    try {
      const h1 = await service.start_current_project({
        operation: "translate",
        scope: { kind: "all" },
      });
      await h1.completion;
      expect(run.mock.calls[0]?.[1]).toEqual({ operation: "translate", item_statuses: ["NONE"] });

      expect(
        await service.start({
          operation: "retranslate",
          scope: { kind: "items", item_ids: [2, 1, 2] },
        }),
      ).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1]?.[1]).toEqual({ operation: "retranslate", item_ids: [2, 1] });
      expect(run.mock.calls[1]?.[2].model.id).toBe("translation");

      const invalid_workbench: JsonRecord[] = [
        { operation: "translate", scope: { kind: "all" }, include_errors: true },
        { operation: "translate", scope: {} },
        { operation: "translate", scope: { kind: "items", item_ids: [] } },
        { operation: "translate", scope: { kind: "items", item_ids: [false, 0, 1.5] } },
      ];
      for (const req of invalid_workbench) {
        await expect(service.start(req)).rejects.toMatchObject({
          code: "request.validation_failed",
        });
      }

      await gate.run_project_write(async () => {
        await expect(
          service.start({ operation: "translate", scope: { kind: "all" } }),
        ).rejects.toMatchObject({ code: "runtime.busy" });
      });

      const lease = gate.begin_runtime("agent");
      for (const req of [
        {},
        { item_ids: [] },
        { item_statuses: [] },
        { item_ids: [0] },
        { item_ids: [1.5] },
        { item_ids: [Number.MAX_SAFE_INTEGER + 1] },
        { item_statuses: ["ALL"] },
        {
          item_ids: [1],
          targets: { target_language: "ZH", items: [{ item_id: 1, fp: "fp-1" }] },
        },
        { targets: { target_language: "ZH", items: [] } },
        { scope: { kind: "all" }, include_errors: false },
      ]) {
        await expect(
          service.run_under_agent(
            lease,
            new AbortController().signal,
            normalize_model_config({ id: "agent" }, "agent"),
            req as unknown as BatchTranslationSelection,
            "agent-chat",
          ),
        ).rejects.toMatchObject({ code: "request.validation_failed" });
      }
      gate.finish_runtime(lease);
    } finally {
      await runtime.dispose();
    }
  });

  it("结束日志等待终态收尾，并发工程共享日志文件且各自归属完整", async () => {
    for (const fail of [false, true]) {
      const { service, runtime, append } = setup();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      runtime.subscribe(async (_s, [snap]) => {
        if (snap?.status !== "done") return;
        entered.resolve();
        await release.promise;
        if (fail) throw new Error("publication failed");
      });
      const handle = await service.start_current_project({
        operation: "translate",
        scope: { kind: "all" },
      });
      try {
        await entered.promise;
        expect(append).not.toHaveBeenCalled();
        release.resolve();
        if (fail) await expect(handle.completion).rejects.toThrow();
        else await expect(handle.completion).resolves.toMatchObject({ status: "done" });
        const scope = { project_path: PROJECT_PATH, run_id: handle.run_id };
        expect(append.mock.calls.map(([r]) => r)).toMatchObject(
          fail
            ? [
                { level: "error", scope },
                { level: "info", scope },
              ]
            : [{ level: "info", scope }],
        );
      } finally {
        release.resolve();
        await runtime.dispose();
        await handle.completion.catch(() => undefined);
      }
    }

    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "concurrent-trans-"));
    const log = new LogManager({ logDir: dir.path, targets: { console: false } });
    const paths = ["a.lg", "b.lg"].map((name) => path.join(dir.path, name));
    const runs = paths.map((p) => setup(p, log));
    const finish = Promise.withResolvers<"done">();
    for (const { run } of runs) {
      run.mockImplementation((_h, _c, _ctx, run_log) => {
        run_log.append({ level: "info", content: "执行中" });
        return finish.promise;
      });
    }
    try {
      const handles = await Promise.all(
        runs.map(({ service }) =>
          service.start_current_project({ operation: "translate", scope: { kind: "all" } }),
        ),
      );
      finish.resolve("done");
      await Promise.all(handles.map(({ completion }) => completion));
      const [date] = log.files.list_dates();
      const records = fs
        .readFileSync(path.join(dir.path, `app.${date}.jsonl`), "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l) as LogFileRecord);
      expect(records).toHaveLength(4);
      for (const [i, p] of paths.entries()) {
        const scope = { project_path: p, run_id: handles[i]!.run_id };
        expect(records.filter((r) => r.scope?.project_path === p).map((r) => r.scope)).toEqual([
          scope,
          scope,
        ]);
      }
    } finally {
      finish.resolve("done");
      await Promise.all(runs.map(({ runtime }) => runtime.dispose()));
      await log.shutdown();
    }
  });

  it("Agent 模式隔离模型配置、互斥工作台启动、等待完成并附带会话日志作用域", async () => {
    const { service, runtime, gate, run, append } = setup();
    const work = Promise.withResolvers<void>();
    run.mockImplementation(async (_h, _c, _ctx, log) => {
      log.append({ level: "info", content: "执行中" });
      await work.promise;
      return "done";
    });
    const lease = gate.begin_runtime("agent");
    const inherited = normalize_model_config(
      { id: "agent", model_id: "agent-model", thinking: { level: "HIGH" } },
      "agent",
    );
    try {
      const pending = service.run_under_agent(
        lease,
        new AbortController().signal,
        inherited,
        { item_ids: [2], item_statuses: ["NONE"] },
        "agent-chat",
      );
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      expect(run.mock.calls[0]?.[2].model).toMatchObject({
        id: "agent",
        model_id: "agent-model",
        thinking: { level: "HIGH" },
      });
      expect(run.mock.calls[0]?.[2].model.thinking).not.toBe(inherited.thinking);
      await expect(
        service.start({ operation: "translate", scope: { kind: "all" } }),
      ).rejects.toMatchObject({
        code: "runtime.busy",
      });
      work.resolve();
      const { status, run_id } = await pending;
      expect(status).toBe("done");
      const scope = { project_path: PROJECT_PATH, chat_id: "agent-chat", run_id };
      expect(append.mock.calls.map(([r]) => r.scope)).toEqual([scope, scope]);
      expect(gate.get_snapshot().agent).toBe(true);
    } finally {
      gate.finish_runtime(lease);
      await runtime.dispose();
    }
  });

  it("Agent 按 ID 或清单与状态取交集，清单先核对整批指纹再派发", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-agent-targets-"));
    const project_path = path.join(dir.path, "targets.lg");
    const original = ["PROCESSED", "EXCLUDED", "NONE", "NONE"].map((status, i) =>
      create_item({
        id: i + 1,
        src: `Source ${i}`,
        dst: "原有译文",
        status,
        file_path: "text.txt",
        row: i,
      }),
    );
    const ctx = await create_db_service(project_path, async (database) => {
      await database.transaction(project_path, (w) => {
        w.set_items(project_path, original);
        w.upsert_meta_entries(project_path, { source_language: "EN", target_language: "ZH" });
      });
    });
    const lease = ctx.gate.begin_runtime("agent");
    const model = normalize_model_config(
      { id: "fake", threshold: { concurrency_limit: 1 } },
      "fake",
    );
    try {
      await ctx.cache.refresh();
      const frames: BatchTaskSnapshot[] = [];
      ctx.runtime.subscribe((_s, changes) => {
        frames.push(...changes);
      });

      // 固定第二、三条的基线，先重译清单外的第一条。
      const targets = {
        target_language: "ZH",
        items: [2, 3].map((item_id) => ({
          item_id,
          fp: project_agent_workspace_item(ctx.cache.items.readItem(item_id)!).fp,
        })),
      };
      const run = (request: BatchTranslationSelection) =>
        ctx.service.run_under_agent(
          lease,
          new AbortController().signal,
          model,
          request,
          "agent-chat",
        );
      const res = await run({ item_ids: [1, 2, 1], item_statuses: ["PROCESSED"] });
      expect(frames.find((f) => f.progress !== null)).toMatchObject({
        translation: { pending_item_ids: [1] },
        progress: { total: 1, succeeded: 0 },
      });
      expect(res).toMatchObject({ status: "done", progress: { total: 1, succeeded: 1 } });
      expect(ctx.execute_unit.mock.calls[0]![0].config_snapshot).toMatchObject({
        target_language: "ZH",
      });
      expect("source_language" in ctx.execute_unit.mock.calls[0]![0].config_snapshot).toBe(false);
      expect(await ctx.database.get_all_items(project_path)).toEqual([
        { ...original[0], dst: "新译文" },
        ...original.slice(1),
      ]);

      await ctx.cache.refresh();
      ctx.execute_unit.mockClear();
      await expect(run({ item_ids: [1, 2], item_statuses: ["NONE"] })).resolves.toMatchObject({
        status: "done",
        progress: { total: 0, succeeded: 0 },
      });
      await expect(run({ item_ids: [3, 99], item_statuses: ["NONE"] })).rejects.toMatchObject({
        cause: { code: "request.validation_failed" },
        result: { status: "error" },
      });
      expect(ctx.execute_unit).not.toHaveBeenCalled();

      // 第二条已排除，第四条虽待译但不在清单中。
      const request = { targets, item_statuses: ["NONE"] } as const;
      await expect(run(request)).resolves.toMatchObject({ progress: { total: 1, succeeded: 1 } });
      expect(await ctx.database.get_all_items(project_path)).toEqual([
        { ...original[0], dst: "新译文", status: "PROCESSED" },
        original[1],
        { ...original[2], dst: "新译文", status: "PROCESSED" },
        original[3],
      ]);

      // 第三条已不匹配 NONE，复用旧清单仍须先拒绝失效指纹。
      await ctx.cache.refresh();
      ctx.execute_unit.mockClear();
      await expect(run(request)).rejects.toMatchObject({
        cause: {
          code: "data.revision_conflict",
          public_details: { reason: "fp_mismatch", item_id: 3 },
        },
        result: { status: "error" },
      });
      expect(ctx.execute_unit).not.toHaveBeenCalled();
    } finally {
      ctx.gate.finish_runtime(lease);
      await ctx.dispose();
    }
  });

  it("历史工程批量翻译保留旧分析物理表、正式术语与资产，并只投影当前能力", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-batch-history-"));
    const project_path = path.join(dir.path, "history.lg");
    const legacy_stats = { processed_line: 90, total_tokens: 500, time: 120 };
    const read_history = () => {
      using raw = new Database(project_path);
      return {
        checkpoints: raw.prepare("SELECT * FROM analysis_item_checkpoint").all(),
        prompts: raw.prepare("SELECT * FROM rules WHERE type = 'analysis_prompt'").all(),
        meta: raw.prepare("SELECT * FROM meta WHERE key LIKE '%analysis%' ORDER BY key").all(),
      };
    };

    const ctx = await create_db_service(project_path, async (database) => {
      await database.transaction(project_path, (w) => {
        w.set_items(project_path, [
          create_item({ id: 1, src: "Hello", file_path: "text.txt", row: 0 }),
        ]);
        w.set_rules(project_path, "glossary", [
          { entry_id: "HELLO", src: "Hello", dst: "你好", info: "", case_sensitive: false },
        ]);
        w.set_rule_text(project_path, "translation_prompt", "Translate to {target_language}");
        w.upsert_meta_entries(project_path, {
          translation_prompt_enable: true,
          source_language: "EN",
          target_language: "ZH",
          translation_extras: legacy_stats,
        });
        w.add_asset(project_path, "text.txt", Buffer.from("Hello"), "TXT");
      });
      await database.close();
      using raw = new Database(project_path);
      raw.exec("CREATE TABLE analysis_item_checkpoint (item_id INTEGER PRIMARY KEY, status TEXT);");
      raw.prepare("INSERT INTO analysis_item_checkpoint VALUES (1, 'PROCESSED')").run();
      raw
        .prepare("INSERT INTO rules (type, data) VALUES (?, ?)")
        .run("analysis_prompt", JSON.stringify({ text: "legacy" }));
      raw
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run("project_runtime_revision.analysis", "77");
    });

    const before = read_history();
    try {
      await ctx.cache.refresh();
      expect(
        await ctx.database.read(project_path, (a) =>
          new ProjectDataReader(a).build_manifest(project_path),
        ),
      ).not.toHaveProperty("sectionRevisions.analysis");
      expect(ctx.cache.prompts.readBlock()).not.toHaveProperty("analysis");

      const handle = await ctx.service.start_current_project({
        operation: "translate",
        scope: { kind: "all" },
      });
      expect(await handle.completion).toMatchObject({
        status: "done",
        progress: { total: 1, succeeded: 1 },
      });
      expect(await ctx.database.get_all_items(project_path)).toMatchObject([
        { dst: "新译文", status: "PROCESSED" },
      ]);
      expect(await ctx.database.get_rules(project_path, "glossary")).toHaveLength(1);
      expect((await ctx.database.get_all_meta(project_path))["translation_extras"]).toEqual(
        legacy_stats,
      );
    } finally {
      await ctx.dispose();
    }
    expect(read_history()).toEqual(before);
  });
});
