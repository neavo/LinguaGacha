import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { default_native_fs } from "../../native/native-fs";
import { JsonTool } from "../../shared/utils/json-tool";
import { AppPathService } from "./app-path-service";
import { AppSettingService } from "./app-setting-service";

const cleanup_roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (cleanup_roots.length > 0)
    fs.rmSync(cleanup_roots.pop()!, { force: true, recursive: true });
});

function create_service(default_lang: "ZH" | "JA" = "ZH") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-setting-service-"));
  cleanup_roots.push(root);
  const paths = new AppPathService({
    appRoot: root,
    builtinRoot: path.join(root, "builtin"),
    env: {},
    platform: "win32",
  });
  const events: Array<{ topic: string; payload: JsonRecord }> = [];
  const service = new AppSettingService(paths, default_lang, {
    publish: (topic, payload) => events.push({ topic, payload }),
  });
  return { service, paths, config_path: paths.get_config_path(), events };
}

const read_cfg = (p: string) => JsonTool.parseStrict(fs.readFileSync(p, "utf-8")) as JsonRecord;
const write_cfg = (p: string, data: JsonRecord) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JsonTool.stringifyStrict(data), "utf-8");
};

describe("AppSettingService", () => {
  it("首写宿主默认语言一次并保留已保存语言，UI 快照隐藏内部键且白名单更新广播事件", () => {
    // 1. 缺语言仅补写一次默认语言，重启沿用
    const { paths, config_path } = create_service("JA");
    write_cfg(config_path, { request_timeout: 45 });
    const svc = new AppSettingService(paths, "JA");
    const write_spy = vi.spyOn(default_native_fs, "write_file_atomic");
    expect(svc.read_app_language()).toBe("JA");
    const ui = svc.get_app_settings();
    expect(ui.settings.app_language).toBe("JA");
    expect(ui.settings).not.toHaveProperty("models");
    expect(read_cfg(config_path)).toMatchObject({
      app_language: "JA",
      model_selection: expect.any(Object),
    });
    expect(new AppSettingService(paths, "DE").get_app_settings().settings.app_language).toBe("JA");
    expect(write_spy).toHaveBeenCalledTimes(1);

    // 2. 旧配置兼容、白名单更新与广播，剔除已下线工程级旧键
    const { service, config_path: cfg2, events } = create_service();
    write_cfg(cfg2, {
      app_language: "ZH",
      preceding_lines_threshold: 7,
      model_selection: { translation: "model-1", agent: "model-3" },
      models: [{ id: "model-1" }],
      mtool_optimizer_enable: false,
      check_kana_residue: false,
    });
    expect(service.get_app_settings().settings).toMatchObject({
      preceding_lines_threshold: 7,
      following_lines_threshold: 0,
    });
    const updated = service.update_app_settings({
      app_language: "en",
      request_timeout: "45",
      following_lines_threshold: 4.9,
      project_save_mode: "FIXED",
      prompt_enhancement_enable: false,
      agent_approval_mode: "auto",
      mtool_optimizer_enable: true,
    });
    expect(updated.settings).toMatchObject({
      app_language: "EN",
      request_timeout: 45,
      following_lines_threshold: 4,
      project_save_mode: "FIXED",
      prompt_enhancement_enable: false,
      agent_approval_mode: "auto",
    });
    expect(updated.settings).not.toHaveProperty("mtool_optimizer_enable");
    const saved = read_cfg(cfg2);
    expect(saved).toMatchObject({
      model_selection: { agent_batch_translation: "model-1", agent: "model-3" },
      models: [{ id: "model-1" }],
    });
    expect(saved).not.toHaveProperty("check_kana_residue");
    expect(events.at(-1)).toMatchObject({
      topic: "settings.changed",
      payload: {
        keys: expect.arrayContaining([
          "app_language",
          "following_lines_threshold",
          "agent_approval_mode",
        ]),
      },
    });

    // 3. 非法审批值与磁盘写入失败均保留原值且不发布事件
    events.length = 0;
    expect(() => service.update_app_settings({ agent_approval_mode: "unknown" })).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect(() => service.update_app_settings({ agent_approval_mode: "manual" })).toThrow(
      "disk full",
    );
    expect(service.read_setting()["agent_approval_mode"]).toBe("auto");
    expect(read_cfg(cfg2)["agent_approval_mode"]).toBe("auto");
    expect(events).toEqual([]);
  });

  it("实例缓存、临时覆盖不落盘，以及最近项目去重置顶与移除", () => {
    const { service, config_path, events } = create_service();
    write_cfg(config_path, {
      app_language: "ZH",
      request_timeout: 60,
      output_folder_open_on_finish: true,
    });

    // 缓存不感知外部覆写，save_setting 立即刷新
    expect(service.read_setting()["app_language"]).toBe("ZH");
    write_cfg(config_path, { app_language: "EN", request_timeout: 60 });
    expect(service.read_setting()["app_language"]).toBe("ZH");
    service.save_setting({
      app_language: "EN",
      request_timeout: 60,
      output_folder_open_on_finish: true,
    });
    expect(service.read_app_language()).toBe("EN");

    // 临时覆盖只影响运行期读取，不写盘
    service.set_transient_overrides({ request_timeout: 30, output_folder_open_on_finish: false });
    expect(service.read_setting()).toMatchObject({
      request_timeout: 30,
      output_folder_open_on_finish: false,
    });
    expect(read_cfg(config_path)).toMatchObject({
      request_timeout: 60,
      output_folder_open_on_finish: true,
    });
    service.set_transient_overrides(null);
    expect(service.read_setting()).toMatchObject({
      request_timeout: 60,
      output_folder_open_on_finish: true,
    });

    // 最近项目去重置顶与删除
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 16, 9, 30, 5, 12));
    events.length = 0;
    service.add_recent_project({ path: "E:/Novel/alpha.lg" });
    service.add_recent_project({ path: "E:/Novel/beta.lg" });
    const readded = service.add_recent_project({ path: "E:/Novel/alpha.lg" });
    expect(readded["settings"]).toMatchObject({
      recent_projects: [
        { path: "E:/Novel/alpha.lg", name: "alpha.lg", updated_at: "2026-05-16T09:30:05.012" },
        { path: "E:/Novel/beta.lg", name: "beta.lg", updated_at: "2026-05-16T09:30:05.012" },
      ],
    });
    const removed = service.remove_recent_project({ path: "E:/Novel/beta.lg" });
    expect(removed["settings"]).toMatchObject({ recent_projects: [{ path: "E:/Novel/alpha.lg" }] });
    expect(events).toHaveLength(4);
  });
});
