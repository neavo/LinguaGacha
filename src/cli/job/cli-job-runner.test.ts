import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../shared/error";
import { create_batch_task_snapshot, empty_batch_task_progress } from "../../domain/batch-task";
import type {
  BatchTaskProgress,
  BatchTaskSnapshot,
  BatchTaskSnapshotListener,
} from "../../domain/batch-task";
import type { CLICommandOptions, CLICommandResources } from "../cli-parser";
import { run_cli_job } from "./cli-job-runner";
import { build_cli_task_input } from "./cli-task-input";

const cleanup_roots: string[] = [];

afterEach(() => {
  for (const root of cleanup_roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

describe("run_cli_job", () => {
  it("按顺序创建临时工程、屏蔽默认预设、等终态后生成译文并清理，原生备份提示仅写 stderr", async () => {
    const paths = create_cli_paths();
    const harness = create_harness();
    const source_operation = { saved_assets: 1, directory_changes: ["game"] };
    harness.create_project_commit.mockImplementationOnce(
      async (req: { path: string }, notify?: () => void) => {
        harness.record_temp_project(req.path);
        notify?.();
        return { source_operation };
      },
    );

    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const command = create_command(paths);
      const run_promise = run_cli_job(harness.services, command, harness.reporter);
      await wait_started(harness, run_promise);
      expect(harness.generate).not.toHaveBeenCalled();

      await harness.emit("running", { total: 4, succeeded: 2, failed: 1 });
      await harness.emit("done", { total: 4, succeeded: 3, failed: 1 });
      await expect(run_promise).resolves.toBeUndefined();

      expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.any(String));
      expect(stdout).not.toHaveBeenCalled();
      expect(harness.apply_input).toHaveBeenCalledWith(await build_cli_task_input(command));
      expect(harness.generate).toHaveBeenCalledWith(paths.output_dir);
      expect(
        harness.events.filter((e) =>
          ["apply", "start", "gen", "unload", "finished:done"].includes(e),
        ),
      ).toEqual(["apply", "start", "gen", "unload", "finished:done"]);
      expect(harness.overrides.mock.calls).toEqual([
        [
          expect.objectContaining({
            glossary_default_preset: "",
            output_folder_open_on_finish: false,
          }),
        ],
        [null],
      ]);
      expect(harness.reporter.emit_finished).toHaveBeenCalledWith(
        "done",
        undefined,
        [],
        source_operation,
      );
      expect(harness.subscriber_count()).toBe(0);
      expect(fs.existsSync(path.dirname(harness.created_paths[0]!))).toBe(false);
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("零条目输入跳过批量运行，将排除文件随错误终态上报", async () => {
    const paths = create_cli_paths();
    const harness = create_harness({ totalItems: 0 });
    harness.generate.mockRejectedValueOnce(
      new AppError("project.no_files", {
        public_details: { reason: "no_generatable_files", excluded_files: ["document.generic"] },
      }),
    );
    await expect(
      run_cli_job(harness.services, create_command(paths), harness.reporter),
    ).rejects.toMatchObject({
      code: "project.no_files",
    });
    expect(harness.start_task).not.toHaveBeenCalled();
    expect(harness.reporter.emit_finished).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ code: "project.no_files" }),
      ["document.generic"],
      undefined,
    );
  });

  it("输入或任意规则资源文件缺失时在任何工程副作用前失败", async () => {
    const paths = create_cli_paths();
    const harness = create_harness();

    const missing_input = create_command(paths);
    missing_input.inputPaths = [path.join(paths.root, "missing.txt")];
    await expect(run_cli_job(harness.services, missing_input, harness.reporter)).rejects.toThrow(
      "Input path does not exist",
    );
    expect(fs.existsSync(paths.output_dir)).toBe(false);

    for (const key of [
      "promptPath",
      "glossaryPath",
      "preReplacementPath",
      "postReplacementPath",
      "textPreservePath",
    ] as const) {
      await expect(
        run_cli_job(
          harness.services,
          create_command(paths, { resources: { [key]: path.join(paths.root, `missing-${key}`) } }),
          harness.reporter,
        ),
      ).rejects.toThrow("Resource file does not exist");
    }
    expect(harness.create_project_commit).not.toHaveBeenCalled();
    expect(harness.overrides).not.toHaveBeenCalled();
  });

  it("任务失败跳过译文生成，卸载失败仍清理临时工程，双失败保留 AggregateError 顺序", async () => {
    const paths = create_cli_paths();

    // 1) 任务失败 -> 跳过生成、重置覆盖、清理临时工程。
    const task_fail = create_harness();
    const p1 = run_cli_job(task_fail.services, create_command(paths), task_fail.reporter);
    const e1_promise = p1.catch((e: unknown) => e);
    await wait_started(task_fail, p1);
    await task_fail.emit("error");
    const e1 = await e1_promise;
    expect(e1).toBeInstanceOf(Error);
    expect(task_fail.generate).not.toHaveBeenCalled();
    expect(task_fail.overrides).toHaveBeenLastCalledWith(null);
    expect(task_fail.subscriber_count()).toBe(0);
    expect(fs.existsSync(path.dirname(task_fail.created_paths[0]!))).toBe(false);

    // 2) 任务与卸载同时失败 -> AggregateError 按顺序保留两个异常并清理临时工程。
    const unload_err = new Error("unload failed");
    const both_fail = create_harness({ unloadFailure: unload_err });
    const p2 = run_cli_job(both_fail.services, create_command(paths), both_fail.reporter);
    const e2_promise = p2.catch((e: unknown) => e);
    await wait_started(both_fail, p2);
    await both_fail.emit("error");
    const e2 = await e2_promise;
    expect(e2).toBeInstanceOf(AggregateError);
    expect((e2 as AggregateError).errors).toEqual([
      expect.objectContaining({ message: "Translation task failed" }),
      unload_err,
    ]);
    expect(both_fail.reporter.emit_finished).toHaveBeenCalledWith("error", e2, [], undefined);
    expect(fs.existsSync(path.dirname(both_fail.created_paths[0]!))).toBe(false);
  });
});

function create_harness(options: { unloadFailure?: Error; totalItems?: number } = {}) {
  const events: string[] = [];
  const created_paths: string[] = [];
  const listeners = new Set<BatchTaskSnapshotListener>();
  const completion = Promise.withResolvers<{
    status: "done" | "idle" | "error";
    progress: BatchTaskSnapshot["progress"];
  }>();
  const task_started = Promise.withResolvers<void>();

  const reporter = {
    emit_started: vi.fn(() => events.push("started")),
    emit_progress: vi.fn(() => events.push("progress")),
    emit_finished: vi.fn((status: unknown) => events.push(`finished:${String(status)}`)),
  };
  const overrides = vi.fn();
  const record_temp_project = (file_path: string) => {
    created_paths.push(file_path);
    cleanup_roots.push(path.dirname(file_path));
    fs.writeFileSync(file_path, "sentinel", "utf-8");
  };
  const create_project_commit = vi.fn(async (req: { path: string }, _notify?: () => void) => {
    record_temp_project(req.path);
    return {};
  });
  const apply_input = vi.fn(async (_input?: unknown) => {
    events.push("apply");
    return { accepted: true, changes: [] };
  });
  const unload = vi.fn(async () => {
    events.push("unload");
    if (options.unloadFailure) throw options.unloadFailure;
  });
  const start_task = vi.fn(async () => {
    events.push("start");
    task_started.resolve();
    return { run_id: "test", signal: new AbortController().signal, completion: completion.promise };
  });
  const generate = vi.fn(async (output_dir: string) => {
    events.push("gen");
    return {
      accepted: true as const,
      excluded_files: [],
      output_path: path.join(output_dir, "t"),
      bilingual_output_path: path.join(output_dir, "b"),
    };
  });

  const total = options.totalItems ?? 4;
  const project = {
    summary: {
      read_translation_stats: () => ({
        projectPath: "test.lg",
        stats: {
          total_items: total,
          completed_count: 0,
          skipped_count: 0,
          pending_count: total,
          completion_percent: 0,
        },
      }),
    },
    generation: { generate_files_to_directory: generate },
    batchTasks: {
      subscribe: (listener: BatchTaskSnapshotListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    batchTranslation: { start_current_project: start_task },
  };

  return {
    services: {
      app: { settings: { set_transient_overrides: overrides } },
      projects: { require: () => project },
      create_project: async (req: { path: string }, notify?: () => void) => ({
        ...(await create_project_commit(req, notify)),
        project: { projectId: "fixture" },
      }),
      apply_task_input: (_p: typeof project, input: unknown) => apply_input(input),
      close_project: unload,
    } as unknown as import("./cli-job-runner").CLIJobServices,
    apply_input,
    create_project_commit,
    created_paths,
    events,
    generate,
    overrides,
    record_temp_project,
    reporter,
    start_task,
    subscriber_count: () => listeners.size,
    task_started: task_started.promise,
    emit: async (
      status: BatchTaskSnapshot["status"],
      progress: Partial<BatchTaskProgress> = {},
    ) => {
      const snapshot: BatchTaskSnapshot = {
        ...create_batch_task_snapshot("fixture", "translation", "standalone"),
        status,
        progress: {
          ...empty_batch_task_progress("item", progress.total ?? 0),
          succeeded: progress.succeeded ?? 0,
          failed: progress.failed ?? 0,
        },
      };
      await Promise.all(
        [...listeners].map(async (l) => {
          await l(
            {
              revision: 1,
              project_path: "fixture.lg",
              activity: {
                id: "fixture",
                start_time: 1,
                usage: { input_tokens: 0, reasoning_tokens: 0, output_tokens: 0 },
              },
              tasks: [snapshot],
              last_translation: null,
            },
            [snapshot],
          );
        }),
      );
      if (status === "done" || status === "error")
        completion.resolve({ status, progress: snapshot.progress });
    },
  };
}

async function wait_started(
  harness: ReturnType<typeof create_harness>,
  run_promise: Promise<unknown>,
) {
  await Promise.race([
    harness.task_started,
    run_promise.then(() => {
      throw new Error("CLI job finished before starting task");
    }),
  ]);
}

function create_command(
  paths: { input_path: string; output_dir: string },
  options: { resources?: Partial<CLICommandResources> } = {},
): CLICommandOptions {
  return {
    command: "translate",
    inputPaths: [paths.input_path],
    outputDir: paths.output_dir,
    sourceLanguage: "JA",
    targetLanguage: "ZH",
    resources: {
      promptPath: null,
      glossaryPath: null,
      preReplacementPath: null,
      postReplacementPath: null,
      textPreservePath: null,
      ...options.resources,
    },
  };
}

function create_cli_paths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-cli-job-"));
  cleanup_roots.push(root);
  const input_path = path.join(root, "script.txt");
  fs.writeFileSync(input_path, "原文", "utf-8");
  return { input_path, output_dir: path.join(root, "out"), root };
}
