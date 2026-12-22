import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { afterEach, expect, it, vi } from "vitest";
import { AgentWorkspaceRunner } from "../backend/agent/workspace/runtime/runner";
import { normalize_model_config } from "../domain/model";
import { prepare_agent_runtime } from "../test/agent-runtime-fixture";
import { workspace_execution } from "../test/agent-workspace-fixture";
import { run_cli_command } from "./cli-runner";

const mocks = vi.hoisted(() => ({ register: vi.fn(), dispose: vi.fn(), stdout: vi.fn() }));
vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    off: vi.fn(),
    whenReady: async () => {},
    isPackaged: false,
    getPreferredSystemLanguages: () => ["en-US"],
  },
  session: {},
}));
vi.mock("../native/app-proxy", () => ({ configure_app_proxy: async () => {} }));
vi.mock("../native/image-text-host", () => ({
  create_image_text_host: () => Object.assign(vi.fn(), { dispose: mocks.dispose }),
}));
vi.mock("../backend/agent/agent-model", async (original) => ({
  ...(await original<typeof import("../backend/agent/agent-model")>()),
  register_agent_model: mocks.register,
}));
vi.mock("./cli-output", () => ({ write_stdout: mocks.stdout }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(["成功", "无产物", "清理失败"])(
  "无头工程%s时终态与退出码一致，并清除临时工作区",
  async (scenario) => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-"));
    const root = temp.path;
    const builtin = prepare_agent_runtime(root);
    const configPath = path.join(root, "settings.json");
    const config = JSON.stringify({
      app_language: "EN",
      translation_save_mode: "MANUAL",
      glossary_default_preset: "builtin:test.json",
    });
    fs.writeFileSync(configPath, config);
    fs.mkdirSync(path.join(builtin, "glossary/preset"), { recursive: true });
    fs.writeFileSync(
      path.join(builtin, "glossary/preset/test.json"),
      '[{"src":"HP","dst":"生命值"}]',
    );
    const inputPath = path.join(root, "novel.txt");
    fs.writeFileSync(inputPath, "HP");
    const existing = path.join(root, "novel_glossary.json");
    fs.writeFileSync(existing, "old");

    // 只替换模型和脚本子进程，保留真实的工程、技能加载、会话、路径查询与事件传递。
    const provider = fauxProvider({ models: [{ id: "cli-test", contextWindow: 256000 }] });
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall("workspace_run", { script: "console.log(1)" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("完成"),
    ]);
    mocks.register.mockImplementation((models: MutableModels) => {
      models.setProvider(provider.provider);
      return {
        model: provider.getModel(),
        thinkingLevel: "off",
        model_config: normalize_model_config(null, "cli-test"),
      };
    });
    let workspace = "";
    let output = "";
    let manual = true;
    vi.spyOn(AgentWorkspaceRunner.prototype, "run").mockImplementation(async (request) => {
      workspace = request.workspacePath;
      const paths = request.getOutputPaths!();
      output = paths.translated_path;
      manual = paths.manual;
      fs.mkdirSync(path.join(output, "sub"), { recursive: true });
      fs.writeFileSync(path.join(root, "other.log"), "unrelated");
      if (scenario !== "无产物") fs.writeFileSync(path.join(output, "sub/result.txt"), "生命值");
      return workspace_execution();
    });
    if (scenario === "清理失败") mocks.dispose.mockRejectedValueOnce(new Error("cleanup failed"));
    const code = await run_cli_command(
      root,
      { inputPath, outputDir: root, configPath, sourceLanguage: "ALL", targetLanguage: "ZH" },
      { kind: "in_process" },
    );
    const events = mocks.stdout.mock.calls.map(
      ([line]) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(events[0]).toMatchObject({ type: "started", input: inputPath, output_dir: root });
    expect(events.filter((e) => e.type === "tool")).toMatchObject([
      { status: "running" },
      { status: "success" },
    ]);
    expect(events.filter((e) => e.type === "finished")).toEqual([events.at(-1)]);
    const last = events.at(-1)!;
    expect(last).toMatchObject({
      type: "finished",
      status: scenario === "成功" ? "done" : "error",
      summary: "完成",
      outputs: scenario === "无产物" ? [] : [output],
    });
    expect(code).toBe(scenario === "成功" ? 0 : 1);
    expect(manual).toBe(false);
    expect(fs.existsSync(path.resolve(workspace, "../.."))).toBe(false);
    expect(fs.existsSync(path.join(root, "userdata/workspace"))).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(config);
    expect(fs.readFileSync(existing, "utf8")).toBe("old");
    if (scenario === "无产物") expect(last).not.toHaveProperty("glossary");
    else {
      const file = String(last.glossary);
      expect(path.dirname(file)).toBe(root);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([
        { src: "HP", dst: "生命值", info: "", regex: false, case_sensitive: false },
      ]);
    }
  },
);
