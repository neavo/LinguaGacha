import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { afterEach, expect, it, vi } from "vitest";
import { AgentService } from "../backend/agent/agent-service";
import { AgentWorkspaceRunner } from "../backend/agent/workspace/runtime/runner";
import { BackendServices } from "../backend/bootstrap/backend-services";
import { normalize_model_config } from "../domain/model";
import { format_agent_translation_request } from "../shared/agent-input-steps";
import { create_text_resolver } from "../shared/i18n";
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

afterEach(() => vi.resetAllMocks());

/** 仅替换模型响应，保留工程创建、会话、工具分发和事件回传。 */
function setup_mock_model(responses: AssistantMessage[]) {
  const provider = fauxProvider({ models: [{ id: "cli-test", contextWindow: 256000 }] });
  provider.setResponses(responses);
  mocks.register.mockImplementation((models: MutableModels) => {
    models.setProvider(provider.provider);
    return {
      model: provider.getModel(),
      thinkingLevel: "off",
      model_config: normalize_model_config(null, "cli-test"),
    };
  });
}

/** 手动保存设置和既有术语表可暴露配置回写、交付位置错误和覆盖旧成果的问题。 */
function prepare_project(root: string) {
  const builtin = prepare_agent_runtime(root);
  const outputDir = path.join(root, "out");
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
  const existing = path.join(outputDir, "novel_glossary.json");
  fs.writeFileSync(inputPath, "HP");
  fs.mkdirSync(outputDir);
  fs.writeFileSync(existing, "old");
  return { inputPath, outputDir, configPath, config, existing };
}

it.each([
  ["translate", "有产物", "done"],
  ["translate", "空目录", "error"],
  ["translate", "清理失败", "error"],
  ["run", "仅回复", "done"],
  ["run", "有产物", "done"],
  ["run", "模型失败", "error"],
] as const)("%s 在%s时按交付约定报告终态和退出码", async (command, scenario, status) => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-cli-"));
  const root = temp.path;
  const { inputPath, outputDir, configPath, config, existing } = prepare_project(root);
  const prompt = "  仅分析设定并汇报摘要  ";
  const useTool = scenario !== "仅回复" && scenario !== "模型失败";
  const responses: AssistantMessage[] = [];
  if (useTool) {
    responses.push(
      fauxAssistantMessage([fauxToolCall("workspace_run", { script: "console.log(1)" })], {
        stopReason: "toolUse",
      }),
    );
  }
  responses.push(
    scenario === "模型失败"
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "model failed" })
      : fauxAssistantMessage("完成"),
  );
  setup_mock_model(responses);
  if (scenario === "模型失败") vi.spyOn(process.stderr, "write").mockReturnValue(true); // 预期的模型错误会同步写入诊断日志。
  if (scenario === "清理失败") mocks.dispose.mockRejectedValueOnce(new Error("cleanup failed"));

  const create = vi.spyOn(BackendServices.prototype, "create_project");
  const run = vi.spyOn(AgentService.prototype, "run_unattended");
  let workspace = "";
  const outputs: string[] = [];
  // 只替换脚本子进程，交付目录仍由真实工程按本次配置分配。
  vi.spyOn(AgentWorkspaceRunner.prototype, "run").mockImplementation(async (request) => {
    workspace = request.workspacePath;
    const { translated_path, manual } = request.getOutputPaths!();
    expect(manual).toBe(false);
    fs.mkdirSync(path.join(translated_path, "sub"), { recursive: true });
    if (scenario !== "空目录") {
      fs.writeFileSync(path.join(translated_path, "sub/result.txt"), "生命值");
      outputs.push(translated_path);
    }
    return workspace_execution();
  });

  const targetLanguage = "JA";
  const input = command === "translate" ? { command, inputPath } : { command, prompt };
  const code = await run_cli_command(
    root,
    { ...input, outputDir, configPath, targetLanguage },
    { kind: "in_process" },
  );
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      languages: { source_language: "ALL", target_language: targetLanguage },
    }),
  );
  const expectedPrompt =
    command === "translate"
      ? format_agent_translation_request(create_text_resolver("en-US"), [inputPath]).text
      : prompt;
  expect(run).toHaveBeenCalledWith(expectedPrompt, expect.any(AbortSignal));

  const events = mocks.stdout.mock.calls.map(
    ([line]) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(events[0]).toEqual({
    type: "started",
    command,
    ...(command === "translate" ? { input: inputPath } : { prompt }),
    output_dir: outputDir,
    target_language: targetLanguage,
    timestamp: expect.any(String),
  });
  expect(events.every((event) => event.command === command)).toBe(true);
  if (useTool) {
    expect(events.filter((e) => e.type === "tool")).toMatchObject([
      { status: "running" },
      { status: "success" },
    ]);
    expect(fs.existsSync(path.resolve(workspace, "../.."))).toBe(false);
  }
  const last = events.at(-1)!;
  expect(events.filter((e) => e.type === "finished")).toEqual([last]);
  expect(last).toMatchObject({ type: "finished", status, outputs });
  if (scenario === "仅回复") expect(last.summary).toBe("完成");
  if (scenario === "模型失败")
    expect(last.error).toMatchObject({ message: expect.stringContaining("model failed") });
  expect(code).toBe(status === "done" ? 0 : 1);
  expect(fs.existsSync(path.join(root, "userdata/workspace"))).toBe(false);
  expect(fs.readFileSync(configPath, "utf8")).toBe(config);

  expect(fs.readFileSync(existing, "utf8")).toBe("old");
  if (command === "translate" && outputs.length) {
    const file = String(last.glossary);
    expect(path.dirname(file)).toBe(outputDir);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject([{ src: "HP", dst: "生命值" }]);
  } else {
    expect(last).not.toHaveProperty("glossary");
    expect(
      fs
        .readdirSync(outputDir, { withFileTypes: true })
        .filter((item) => item.isFile())
        .map((item) => item.name),
    ).toEqual([path.basename(existing)]);
  }
});
