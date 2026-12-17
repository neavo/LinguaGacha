import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { TranslationWorkerPool } from "../batch-translation/work-unit/translation-worker-pool";
import { ComputeWorkerClient } from "../worker/compute-worker-client";
import { BackendServices, type BackendServicesOptions } from "./backend-services";

function create_options(): BackendServicesOptions {
  return {
    fontsDirectory: "E:/resources/fonts",
    paths: {
      get_builtin_path: (...parts: string[]) => path.resolve("builtin", ...parts),
      get_app_root: () => "E:/linguagacha-backend-test",
      get_builtin_root: () => "E:/app.asar/builtin",
      get_user_data_path: (name: string) => `E:/UserData/${name}`,
      get_user_data_dir: () => "E:/UserData",
      get_agent_workspace_root_dir: () => "E:/UserData/workspace",
    },
    metadata: {
      build_linguagacha_user_agent: vi.fn(() => "LinguaGacha/Test"),
      read_version_or_default: vi.fn(() => "1.2.3"),
    },
    appSettingService: {
      save_setting: vi.fn(),
      read_setting: () => ({ app_language: "zh-CN" }),
      set_stream_publisher: vi.fn(),
      update_app_settings: vi.fn((request) => ({ settings: request })),
    },
    database: {},
    logManager: { warning: vi.fn(), error: vi.fn(), info: vi.fn() },
    publishEvent: vi.fn(),
    openOutputFolder: vi.fn(),
    workerExecution: { kind: "in_process" },
  } as unknown as BackendServicesOptions;
}

describe("BackendServices", () => {
  it("后台目录检查幂等，工程列表不克隆对话快照，关闭释放共享执行池", async () => {
    const work_unit_dispose = vi.spyOn(TranslationWorkerPool.prototype, "dispose");
    const compute_dispose = vi.spyOn(ComputeWorkerClient.prototype, "dispose");
    const services = new BackendServices(create_options());
    const check = vi.spyOn(services.modelCatalog, "check").mockResolvedValue();
    services.start_model_catalog_check();
    services.start_model_catalog_check();
    expect(check).toHaveBeenCalledOnce();

    const session_snapshot = vi.fn(() => ({ chatId: "large-chat" }));
    vi.spyOn(services, "project_snapshot").mockReturnValue({ project: { projectId: "project-1" } });
    const project = {
      id: "project-1",
      path: "E:/project-1.lg",
      agent: { session_snapshot },
      batchTasks: { build_snapshot: () => ({ revision: 1 }) },
      summary: { read_translation_stats: () => ({ stats: { total_items: 0 } }) },
    } as never;
    services.projects.add(project);

    const receipt = services.list_projects();
    expect(receipt.projects).toMatchObject([{ project: { projectId: "project-1" } }]);
    expect(receipt).not.toHaveProperty("projects.0.agent_snapshot");
    expect(session_snapshot).not.toHaveBeenCalled();

    services.projects.remove(project);
    await services.dispose();
    expect(work_unit_dispose).toHaveBeenCalledTimes(1);
    expect(compute_dispose).toHaveBeenCalledTimes(1);
  });

  it("一个执行池快速失败时仍等待其余执行池释放完毕再汇总异常", async () => {
    const failure = new Error("work unit dispose failed");
    vi.spyOn(TranslationWorkerPool.prototype, "dispose").mockRejectedValueOnce(failure);
    const gate = Promise.withResolvers<void>();
    vi.spyOn(ComputeWorkerClient.prototype, "dispose").mockImplementationOnce(() => gate.promise);

    const services = new BackendServices(create_options());
    let settled = false;
    const disposing = services.dispose().then(
      () => ({ settled: (settled = true), error: null as unknown }),
      (error: unknown) => ({ settled: (settled = true), error }),
    );
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      gate.resolve();
    }
    const result = await disposing;
    expect(result.error).toBeInstanceOf(AggregateError);
    expect((result.error as AggregateError).errors).toEqual([failure]);
  });

  it("关闭工程卸载后若残余清理失败，记录告警并按关闭完成返回", async () => {
    const options = create_options();
    options.database = { close_project: vi.fn(async () => {}) } as never;
    const services = new BackendServices(options);
    const cleanup_error = new Error("residual cleanup error");
    const warning = vi.fn();
    const project = {
      id: "project-1",
      path: "E:/project-1.lg",
      gate: { busy: false, stop_project_writes: vi.fn(async () => {}) },
      agent: { dispose: vi.fn(async () => Promise.reject(cleanup_error)) },
      batchTasks: { dispose: vi.fn(async () => {}) },
      unsubscribe: vi.fn(),
      log: { warning },
    } as never;
    services.projects.add(project);

    const receipt = await services.close_project("project-1");
    expect(receipt).toEqual({ projects: [] });
    expect(services.projects.get("project-1")).toBeUndefined();
    expect(warning).toHaveBeenCalledOnce();
    expect(warning.mock.calls[0]?.[1]).toMatchObject({ source: "project_close" });
    await services.dispose();
  });
});
