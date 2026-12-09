import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CLICommandOptions } from "./cli-parser";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  when_ready: vi.fn(),
  configure_proxy: vi.fn(),
  dispose_resources: vi.fn(),
  dispose_services: vi.fn(),
  run_cli_job: vi.fn(),
}));

const backend_services = { dispose: mocks.dispose_services };
const backend_resources = {
  paths: {},
  metadata: {},
  settings: {},
  database: {},
  logManager: {},
  dispose: mocks.dispose_resources,
};

vi.mock("electron", () => ({
  app: {
    whenReady: mocks.when_ready,
    isPackaged: false,
    getPreferredSystemLanguages: () => ["de-AT"],
  },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
}));
vi.mock("../backend/bootstrap/backend-resources", () => ({
  BackendResources: class {
    static async start() {
      mocks.events.push("resources");
      return backend_resources;
    }
  },
}));
vi.mock("../backend/bootstrap/backend-services", () => ({
  BackendServices: class {
    constructor() {
      mocks.events.push("services");
      return backend_services;
    }
  },
}));
vi.mock("./job/cli-job-runner", () => ({ run_cli_job: mocks.run_cli_job }));
vi.mock("../native/app-proxy", () => ({ configure_app_proxy: mocks.configure_proxy }));
vi.mock("./cli-output", () => ({ write_stdout: vi.fn() }));

import { run_cli_command } from "./cli-runner";

const CMD: CLICommandOptions = {
  command: "translate",
  inputPaths: ["script.txt"],
  outputDir: "out",
  sourceLanguage: "JA",
  targetLanguage: "ZH",
  resources: {
    promptPath: null,
    glossaryPath: null,
    preReplacementPath: null,
    postReplacementPath: null,
    textPreservePath: null,
  },
};

beforeEach(() => {
  mocks.events.length = 0;
  mocks.when_ready.mockReset().mockImplementation(async () => mocks.events.push("ready"));
  mocks.configure_proxy.mockReset().mockImplementation(async () => mocks.events.push("proxy"));
  mocks.dispose_services
    .mockReset()
    .mockImplementation(async () => mocks.events.push("dispose-services"));
  mocks.dispose_resources
    .mockReset()
    .mockImplementation(async () => mocks.events.push("dispose-resources"));
  mocks.run_cli_job.mockReset().mockImplementation(async () => mocks.events.push("job"));
});

describe("run_cli_command", () => {
  it("按代理先于后端的顺序启动并逆序释放，代理失败阻断启动", async () => {
    await run_cli_command("E:/App", CMD, { kind: "in_process" });
    expect(mocks.events).toEqual([
      "ready",
      "proxy",
      "resources",
      "services",
      "job",
      "dispose-services",
      "dispose-resources",
    ]);

    mocks.events.length = 0;
    const proxy_err = new Error("LG_PROXY invalid");
    mocks.configure_proxy.mockRejectedValueOnce(proxy_err);
    await expect(run_cli_command("E:/App", CMD, { kind: "in_process" })).rejects.toBe(proxy_err);
    expect(mocks.events).toEqual(["ready"]);
  });

  it("job 与两层收尾同时失败时按发生顺序保留全部异常", async () => {
    const job_err = new Error("job failed");
    const svc_err = new Error("services failed");
    const res_err = new Error("resources failed");
    mocks.run_cli_job.mockRejectedValue(job_err);
    mocks.dispose_services.mockRejectedValue(svc_err);
    mocks.dispose_resources.mockRejectedValue(res_err);

    const error = await run_cli_command("E:/App", CMD, { kind: "in_process" }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([job_err, svc_err, res_err]);
  });
});
