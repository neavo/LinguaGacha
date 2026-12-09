import { describe, expect, it } from "vitest";
import {
  build_project_execution_settings,
  parse_project_language_patch,
  parse_project_settings_patch,
  read_project_language_settings,
  read_project_settings,
} from "./project-settings";

describe("项目设置", () => {
  it("历史项目逐字段回退并优先 meta 开关，执行快照以项目语言覆盖应用设置", () => {
    expect(
      read_project_language_settings({
        source_language: "",
        target_language: " ko ",
        prefilter_config: { source_language: "en" },
      }),
    ).toEqual({ source_language: "EN", target_language: "KO" });
    expect(
      read_project_language_settings({ source_language: "ALL", target_language: "XX" }),
    ).toEqual({
      source_language: "ALL",
      target_language: "ZH",
    });
    expect(
      read_project_settings({
        mtool_optimizer_enable: false,
        prefilter_config: { mtool_optimizer_enable: true },
      }),
    ).toEqual({ source_language: "JA", target_language: "ZH", mtool_optimizer_enable: false });

    expect(
      build_project_execution_settings(
        { source_language: "KO", request_timeout: 30 },
        { source_language: "EN", target_language: "DE" },
      ),
    ).toMatchObject({ source_language: "EN", target_language: "DE", request_timeout: 30 });
  });

  it("请求补丁边界拒绝未知字段、非法类型与不支持的语言", () => {
    expect(parse_project_language_patch({ target_language: "zh-hant" })).toEqual({
      target_language: "ZH-HANT",
    });
    expect(parse_project_settings_patch({ mtool_optimizer_enable: false })).toEqual({
      mtool_optimizer_enable: false,
    });
    expect(() => parse_project_language_patch({ mtool_optimizer_enable: false })).toThrow();
    for (const bad of [
      { target_language: "ALL" },
      { source_language: 1 },
      { app_language: "ZH" },
      { mtool_optimizer_enable: 0 },
    ]) {
      expect(() => parse_project_settings_patch(bad)).toThrow();
    }
  });
});
