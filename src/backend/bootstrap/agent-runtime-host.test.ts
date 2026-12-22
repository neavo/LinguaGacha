import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolve_app_resources } from "../../native/app-resources";
import { prepare_agent_runtime } from "../../test/agent-runtime-fixture";
import { AgentExecutionRuntime } from "../agent/execution/runtime";
import { AgentRuntimeHost } from "./agent-runtime-host";
import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";

afterEach(() => vi.restoreAllMocks());

it("加载 Agent 资源失败时，先关闭工程服务再释放执行环境并保留两次故障", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-agent-runtime-"));
  const builtinRoot = prepare_agent_runtime(root.path);
  fs.writeFileSync(path.join(builtinRoot, "system.md"), "invalid template");
  const resources = await BackendResources.start({
    appRoot: root.path,
    builtinRoot,
    defaultAppLanguage: "ZH",
    logTargets: { console: false, window: false },
    proxyResolver: { resolveProxy: async () => "DIRECT" },
  });
  const dispose = vi.spyOn(BackendServices.prototype, "dispose");
  const failure = new Error("close failed");
  const close = vi.spyOn(AgentExecutionRuntime.prototype, "close").mockRejectedValueOnce(failure);
  try {
    await expect(
      AgentRuntimeHost.start({
        resources,
        appResources: resolve_app_resources({
          packaged: false,
          projectRoot: root.path,
          resourcesPath: root.path,
        }),
        imageHost: vi.fn(),
        openDirectory: vi.fn(),
        pickSavePath: vi.fn(),
        publishEvent: vi.fn(),
        publishAgent: vi.fn(),
        workerExecution: { kind: "in_process" },
      }),
    ).rejects.toMatchObject({ errors: [{ code: "file.invalid_structure" }, failure] });
    expect(dispose).toHaveBeenCalledBefore(close);
  } finally {
    await resources.dispose();
  }
});
