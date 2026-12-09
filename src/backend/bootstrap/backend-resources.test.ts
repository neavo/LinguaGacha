import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTING } from "../../domain/setting";
import { ProxyDispatcher } from "../../native/proxy-dispatcher";
import { ProxyHttpClient } from "../../native/proxy-http-client";
import { ProjectDatabase } from "../database/database-operations";
import { LogManager } from "../log/log-manager";
import { BackendResources } from "./backend-resources";

let app_root = "";

beforeEach(() => {
  app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-backend-resources-"));
  fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(app_root, { recursive: true, force: true });
});

function create_options() {
  return {
    appRoot: app_root,
    defaultAppLanguage: "JA" as const,
    builtinRoot: path.resolve(process.cwd(), "builtin"),
    logTargets: { console: false, window: false },
    proxyResolver: { resolveProxy: async () => "DIRECT" },
  };
}

describe("BackendResources", () => {
  it("启动交付共享资源与控制台排版，关闭恢复全局 fetch 并释放数据库", async () => {
    const original_fetch = globalThis.fetch;
    const stdout_write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const db_close = vi.spyOn(ProjectDatabase.prototype, "close");

    const resources = await BackendResources.start({ ...create_options(), logTargets: {} });
    try {
      expect(stdout_write.mock.calls[0]?.[0]).toBe("\n");
      expect(stdout_write.mock.calls[1]?.[0]).toContain("LinguaGacha");
      expect(resources.metadata.read_version()).toBe("1.2.3");
      expect(resources.settings.read_app_language()).toBe("JA");
      expect(globalThis.fetch).not.toBe(original_fetch);

      // 创建工程冻结启动时读取的版本号，不受后续磁盘改写影响。
      const project_path = path.join(app_root, "version.lg");
      fs.writeFileSync(path.join(app_root, "version.txt"), "9.0.0");
      await resources.database.create_project(project_path);
      expect((await resources.database.get_all_meta(project_path)).target_app_version).toBe(
        "1.2.3",
      );

      const date = resources.logManager.files.list_dates()[0]!;
      const lines = fs
        .readFileSync(path.join(resources.paths.get_log_dir(), `app.${date}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
      expect(lines).toEqual([
        expect.objectContaining({ content: expect.stringContaining("LinguaGacha") }),
      ]);
    } finally {
      await resources.dispose();
    }
    expect(globalThis.fetch).toBe(original_fetch);
    expect(db_close).toHaveBeenCalledOnce();
  });

  it("启动只读取当前配置并原样保留旧配置、预设和技能文件", async () => {
    const legacy_files = {
      "config.json": '{"activate_model_id":"old-root"}',
      "resource/config.json": '{"activate_model_id":"old-resource"}',
      "resource/preset/custom_prompt/user/zh/mine.txt": "旧提示词",
      "resource/preset/glossary/user/mine.json": "[]",
      "userdata/agent/skill/fixture/SKILL.md": "旧技能",
    };
    for (const [rel, content] of Object.entries(legacy_files)) {
      const target = path.join(app_root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    const config = JSON.stringify({ activate_model_id: "legacy" }, null, 2);
    fs.writeFileSync(path.join(app_root, "userdata", "config.json"), config);

    const resources = await BackendResources.start(create_options());
    try {
      expect(resources.settings.read_setting()["model_selection"]).toEqual(
        DEFAULT_SETTING.model_selection,
      );
      expect(fs.readFileSync(resources.paths.get_config_path(), "utf8")).toBe(config);
      expect(fs.existsSync(resources.paths.get_prompt_user_preset_dir())).toBe(false);
      expect(fs.existsSync(resources.paths.get_agent_user_skill_dir())).toBe(false);
      for (const [rel, content] of Object.entries(legacy_files)) {
        expect(fs.readFileSync(path.join(app_root, rel), "utf8")).toBe(content);
      }
    } finally {
      await resources.dispose();
    }
  });

  it("启动后段失败或调度器关闭失败时均释放数据库、日志并恢复全局 fetch", async () => {
    const original_fetch = globalThis.fetch;
    const install_error = new Error("transport install failed");
    vi.spyOn(ProxyHttpClient.prototype, "install_as_global_fetch").mockImplementationOnce(() => {
      throw install_error;
    });
    const transport_dispose = vi.spyOn(ProxyHttpClient.prototype, "dispose");
    const db_close = vi.spyOn(ProjectDatabase.prototype, "close");
    const log_shutdown = vi.spyOn(LogManager.prototype, "shutdown");

    await expect(BackendResources.start(create_options())).rejects.toBe(install_error);
    expect(transport_dispose).toHaveBeenCalledOnce();
    expect(db_close).toHaveBeenCalledOnce();
    expect(log_shutdown).toHaveBeenCalledOnce();

    db_close.mockClear();
    log_shutdown.mockClear();
    const resources = await BackendResources.start(create_options());
    const close_error = new Error("dispatcher close failed");
    const orig_close = ProxyDispatcher.prototype.close;
    vi.spyOn(ProxyDispatcher.prototype, "close").mockImplementationOnce(async function (
      this: ProxyDispatcher,
    ) {
      orig_close.apply(this);
      throw close_error;
    });
    try {
      await expect(resources.dispose()).rejects.toMatchObject({ errors: [close_error] });
      expect(globalThis.fetch).toBe(original_fetch);
      expect(db_close).toHaveBeenCalledOnce();
      expect(log_shutdown).toHaveBeenCalledOnce();
    } finally {
      await resources.dispose();
    }
  });
});
