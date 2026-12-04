import { describe, expect, it } from "vitest";

import {
  DEFAULT_SETTING,
  CONTEXT_LINES_THRESHOLD_MAX,
  normalize_setting_snapshot,
  Setting,
} from "./setting";

describe("设置快照", () => {
  it.each([
    ["builtin:01_文言文风格.txt", ""],
    ["builtin:01_pre_modern_style.txt", ""],
    ["builtin:02_文学措辞风格.txt", ""],
    ["builtin:02_literary_diction_style.txt", ""],
    ["user:01_文言文风格.txt", "user:01_文言文风格.txt"],
    ["builtin:fixture.txt", "builtin:fixture.txt"],
  ])("清理已移除的内置文风默认引用，保留其他选择：%s", (preset, expected) => {
    const input = { translation_custom_prompt_default_preset: preset };
    expect(Setting.from_json(input).to_json()["translation_custom_prompt_default_preset"]).toBe(
      expected,
    );
    expect(normalize_setting_snapshot(input).translation_custom_prompt_default_preset).toBe(
      expected,
    );
  });

  it.each([
    [{}, "JA"],
    [{ app_language: "ZH" }, "ZH"],
    [{ app_language: "unknown" }, "ZH"],
  ])("仅缺失语言采用宿主默认值：%j", (payload, expected) => {
    expect(Setting.from_json(payload, "JA").to_snapshot().app_language).toBe(expected);
  });

  it.each([
    ["E:\\工程\\renpy_01.lg", "renpy_01.lg"],
    ["/projects/novel.v2.LG", "novel.v2.LG"],
  ])("旧最近工程名称按实际文件名恢复后缀：%s", (path, name) => {
    const payload = {
      recent_projects: [{ path, name: "旧显示名", updated_at: "2026-11-04T12:00:00" }],
    };
    const expected = [{ path, name, updated_at: "2026-11-04T12:00:00" }];
    const setting = Setting.from_json(payload);
    expect(setting.to_json()["recent_projects"]).toEqual(expected);
    expect(normalize_setting_snapshot(payload).recent_projects).toEqual(expected);
  });

  it("旧设置默认保存到工程旁，译文固定目录可独立保留", () => {
    const old = Setting.from_json({ project_fixed_path: "E:/projects" });
    expect(old.to_snapshot()).toMatchObject({
      translation_save_mode: "PROJECT",
      translation_fixed_path: "",
    });
    const updated = old
      .with_setting_value("translation_save_mode", "FIXED")
      .with_setting_value("translation_fixed_path", "E:/translations");
    expect(Setting.from_json(updated.to_json()).to_snapshot()).toMatchObject({
      project_fixed_path: "E:/projects",
      translation_save_mode: "FIXED",
      translation_fixed_path: "E:/translations",
    });
  });
  it("序列化与快照均移除旧输出设置", () => {
    const setting = Setting.from_json({
      deduplication_in_bilingual: false,
      write_translated_name_fields_to_file: true,
      preceding_lines_threshold: 7,
    });
    for (const output of [setting.to_json(), setting.to_snapshot()]) {
      expect(output).not.toHaveProperty("deduplication_in_bilingual");
      expect(output).not.toHaveProperty("write_translated_name_fields_to_file");
      expect(output).toHaveProperty("preceding_lines_threshold", 7);
      expect(output).toHaveProperty("following_lines_threshold", 0);
    }
  });
  it.each([
    ["3.9", 3],
    [-2.8, 0],
    [Infinity, 0],
    [NaN, 0],
    ["bad", 0],
    [CONTEXT_LINES_THRESHOLD_MAX + 1, CONTEXT_LINES_THRESHOLD_MAX],
  ])("前后文读取、更新与快照使用同一计数边界：%s", (value, expected) => {
    for (const field of ["preceding_lines_threshold", "following_lines_threshold"] as const) {
      const setting = Setting.from_json({ [field]: value });
      expect(setting.to_json()[field]).toBe(expected);
      expect(setting.to_snapshot()[field]).toBe(expected);
      expect(Setting.from_json({}).with_setting_value(field, value).to_snapshot()[field]).toBe(
        expected,
      );
      expect(normalize_setting_snapshot({ [field]: value })[field]).toBe(expected);
    }
  });
  it("落盘保留路径空格，快照裁剪路径并归一超时值", () => {
    const setting = Setting.from_json({
      source_language: " en ",
      project_fixed_path: " Mixed/Path ",
      clean_ruby: "1",
      request_timeout: "45",
      recent_projects: [{ path: " p.lg ", name: "工程" }],
    });
    expect(setting.to_json()["project_fixed_path"]).toBe(" Mixed/Path ");
    expect(setting.to_json()).not.toHaveProperty("clean_ruby");
    expect(setting.to_snapshot()).not.toHaveProperty("clean_ruby");
    expect(setting.to_json()).not.toHaveProperty("source_language"); // 语言归项目所有，旧配置字段不再保留
    expect(setting.to_snapshot()).toMatchObject({
      project_fixed_path: "Mixed/Path",
      request_timeout: 45,
    });
    expect(setting.with_setting_value("request_timeout", "bad").to_snapshot().request_timeout).toBe(
      DEFAULT_SETTING.request_timeout,
    );
  });
  it("缺失或非法设置沿用默认值，旧语言字段不进入应用设置快照", () => {
    const snapshot = normalize_setting_snapshot({
      source_language: " en ",
      request_timeout: " ",
      agent_approval_mode: "unknown",
    });
    expect(snapshot).toMatchObject({
      agent_approval_mode: "manual",
      request_timeout: DEFAULT_SETTING["request_timeout"],
    });
    expect(snapshot).not.toHaveProperty("source_language");
    expect(snapshot).not.toHaveProperty("target_language");
  });

  it("结果检查旧字段不会进入设置快照", () => {
    const snapshot = normalize_setting_snapshot({
      check_kana_residue: false,
      check_hangeul_residue: false,
      check_similarity: false,
    });

    expect(snapshot).not.toHaveProperty("check_kana_residue");
    expect(snapshot).not.toHaveProperty("check_hangeul_residue");
    expect(snapshot).not.toHaveProperty("check_similarity");
  });

  it("完整设置规范化模型选择并丢弃旧激活字段", () => {
    const legacy_key = ["activate", "model", "id"].join("_");
    const setting = Setting.from_json({
      [legacy_key]: "legacy",
      model_selection: {
        translation: " translation-model ",

        agent: "agent-model",
        unknown: "ignored",
        agent_search: "obsolete",
      },
    }).to_json();

    expect(setting["model_selection"]).toEqual({
      agent: "agent-model",
      agent_batch_translation: "translation-model",
      agent_search: "deepseek",
      agent_media: null,
    });
    expect(setting).not.toHaveProperty(legacy_key);
  });

  it("仅当 providers 为数组时在序列化中移除历史 models 键", () => {
    expect(
      Setting.from_json({ providers: [], models: [{ id: "old" }] }).to_json(),
    ).not.toHaveProperty("models");
    expect(
      Setting.from_json({ providers: {}, models: [{ id: "old" }] }).to_json()["models"],
    ).toEqual([{ id: "old" }]);
  });
});
