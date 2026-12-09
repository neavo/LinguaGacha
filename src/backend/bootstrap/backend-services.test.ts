import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { work_unit_dispose_mock, planning_dispose_mock } = vi.hoisted(() => ({
  work_unit_dispose_mock: vi.fn(async () => undefined),
  planning_dispose_mock: vi.fn(async () => undefined),
}));

vi.mock("../batch-translation/work-unit/translation-worker-pool", () => ({
  TranslationWorkerPool: class {
    public dispose = work_unit_dispose_mock;
  },
}));
vi.mock("../batch-translation/planning/planning-worker-pool", () => ({
  PlanningWorkerPool: class {
    public dispose = planning_dispose_mock;
  },
}));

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
  beforeEach(() => {
    work_unit_dispose_mock.mockClear();
    planning_dispose_mock.mockClear();
  });

  it("后台目录检查幂等，工程列表不克隆对话快照，关闭释放共享执行池", async () => {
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
    expect(work_unit_dispose_mock).toHaveBeenCalledTimes(1);
    expect(planning_dispose_mock).toHaveBeenCalledTimes(1);
    expect(compute_dispose).toHaveBeenCalledTimes(1);
  });

  it("一个执行池快速失败时仍等待其余执行池释放完毕再汇总异常", async () => {
    const failure = new Error("work unit dispose failed");
    work_unit_dispose_mock.mockRejectedValueOnce(failure);
    const gate = Promise.withResolvers<undefined>();
    planning_dispose_mock.mockImplementationOnce(() => gate.promise);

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
      gate.resolve(undefined);
    }
    const result = await disposing;
    expect(result.error).toBeInstanceOf(AggregateError);
    expect((result.error as AggregateError).errors).toEqual([failure]);
  });
});
