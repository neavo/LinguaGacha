import { afterEach, describe, expect, it, vi } from "vitest";

const { run_backend_runtime } = vi.hoisted(() => ({ run_backend_runtime: vi.fn() }));

vi.mock("./backend-runtime", () => ({ run_backend_runtime }));

/** 宿主注入的完整 workerData。 */
const WORKER_DATA = {
  appRoot: "E:/app",
  resources: {
    builtinRoot: "E:/app.asar/builtin",
    fontsDirectory: "E:/fonts",
    binDirectory: "E:/bin",
    backendParsersDirectory: "E:/backend-parsers",
    agentNodeSeedDirectory: "E:/agent-node-seed",
    agentNpmCliDirectory: "E:/agent-npm-cli",
    agentRuntimeDirectory: "E:/agent-runtime",
  },
  defaultAppLanguage: "JA",
} as const;

describe("Backend Runtime worker 入口", () => {
  afterEach(() => {
    run_backend_runtime.mockReset();
    vi.resetModules();
    vi.doUnmock("node:worker_threads");
  });

  it("缺少 parentPort 时拒绝启动", async () => {
    vi.doMock("node:worker_threads", () => ({
      default: { parentPort: null, workerData: {} },
      parentPort: null,
      workerData: {},
    }));

    await expect(import("./backend-runtime-worker-entry")).rejects.toThrow("missing parentPort");
  });

  it("拒绝缺失的默认应用语言", async () => {
    vi.doMock("node:worker_threads", () => ({
      parentPort: {},
      workerData: { ...WORKER_DATA, defaultAppLanguage: undefined },
    }));
    await expect(import("./backend-runtime-worker-entry")).rejects.toThrow(
      "valid defaultAppLanguage",
    );
    expect(run_backend_runtime).not.toHaveBeenCalled();
  });

  it("把收窄后的 workerData 和 parentPort 交给运行时", async () => {
    const parent_port = {};
    vi.doMock("node:worker_threads", () => ({
      default: { parentPort: parent_port, workerData: WORKER_DATA },
      parentPort: parent_port,
      workerData: WORKER_DATA,
    }));

    await import("./backend-runtime-worker-entry");

    expect(run_backend_runtime).toHaveBeenCalledWith({
      ...WORKER_DATA,
      moduleUrl: expect.stringContaining("backend-runtime-worker-entry"),
      port: parent_port,
    });
  });
});
