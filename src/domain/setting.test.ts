import { describe, expect, it } from "vitest";
import {
  CONTEXT_LINES_THRESHOLD_MAX,
  DEFAULT_SETTING,
  normalize_setting_snapshot,
  Setting,
} from "./setting";

describe("设置快照", () => {
  it("清理已移除的内置预设与历史废弃字段，兼容最近工程文件名与路径裁剪", () => {
    for (const [preset, expected] of [
      ["builtin:01_文言文风格.txt", ""],
      ["builtin:02_literary_diction_style.txt", ""],
      ["user:01_文言文风格.txt", "user:01_文言文风格.txt"],
    ]) {
      expect(
        Setting.from_json({ translation_custom_prompt_default_preset: preset }).to_snapshot()
          .translation_custom_prompt_default_preset,
      ).toBe(expected);
    }

    const legacy_key = ["activate", "model", "id"].join("_");
    const setting = Setting.from_json({
      [legacy_key]: "legacy",
      source_language: "en",
      clean_ruby: "1",
      deduplication_in_bilingual: false,
      write_translated_name_fields_to_file: true,
      check_kana_residue: false,
      project_fixed_path: " Mixed/Path ",
      request_timeout: "45",
      recent_projects: [
        { path: "E:\\工程\\renpy_01.lg", name: "旧名", updated_at: "2026-11-04T12:00:00" },
      ],
      model_selection: { translation: " t-model ", agent: "a-model", agent_search: "obsolete" },
    });
    const json = setting.to_json();
    const snap = setting.to_snapshot();

    for (const removed of [
      legacy_key,
      "source_language",
      "clean_ruby",
      "deduplication_in_bilingual",
      "check_kana_residue",
    ]) {
      expect(json).not.toHaveProperty(removed);
      expect(snap).not.toHaveProperty(removed);
    }
    expect(json["project_fixed_path"]).toBe(" Mixed/Path ");
    expect(snap).toMatchObject({
      project_fixed_path: "Mixed/Path",
      request_timeout: 45,
      translation_save_mode: "PROJECT",
      recent_projects: [
        { path: "E:\\工程\\renpy_01.lg", name: "renpy_01.lg", updated_at: "2026-11-04T12:00:00" },
      ],
    });
    expect(json["model_selection"]).toEqual({
      agent: "a-model",
      agent_batch_translation: "t-model",
      agent_search: "deepseek",
      agent_media: null,
    });
  });

  it("仅缺失语言采用宿主默认值，仅当 providers 为数组时移除旧 models 键，更新值遵守边界", () => {
    expect(Setting.from_json({}, "JA").to_snapshot().app_language).toBe("JA");
    expect(Setting.from_json({ app_language: "unknown" }, "JA").to_snapshot().app_language).toBe(
      "ZH",
    );
    expect(
      Setting.from_json({ providers: [], models: [{ id: "old" }] }).to_json(),
    ).not.toHaveProperty("models");
    expect(
      Setting.from_json({ providers: {}, models: [{ id: "old" }] }).to_json()["models"],
    ).toEqual([{ id: "old" }]);

    const updated = Setting.from_json({})
      .with_setting_value("translation_save_mode", "FIXED")
      .with_setting_value("translation_fixed_path", "E:/translations")
      .with_setting_value("request_timeout", "bad");
    expect(updated.to_snapshot()).toMatchObject({
      translation_save_mode: "FIXED",
      translation_fixed_path: "E:/translations",
      request_timeout: DEFAULT_SETTING.request_timeout,
    });
  });

  it("前后文阈值在读取、更新与快照边界保持一致夹紧", () => {
    for (const [value, expected] of [
      ["3.9", 3],
      [-2.8, 0],
      [NaN, 0],
      ["bad", 0],
      [CONTEXT_LINES_THRESHOLD_MAX + 1, CONTEXT_LINES_THRESHOLD_MAX],
    ] as const) {
      for (const field of ["preceding_lines_threshold", "following_lines_threshold"] as const) {
        expect(Setting.from_json({ [field]: value }).to_snapshot()[field]).toBe(expected);
        expect(Setting.from_json({}).with_setting_value(field, value).to_snapshot()[field]).toBe(
          expected,
        );
        expect(normalize_setting_snapshot({ [field]: value })[field]).toBe(expected);
      }
    }
  });
});
