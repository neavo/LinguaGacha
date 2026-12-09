import { describe, expect, it } from "vitest";

import {
  normalize_app_language,
  resolve_app_locale,
  resolve_overlay_locales,
  resolve_prompt_template_language,
  resolve_system_app_language,
} from "./app-language";

describe("应用语言", () => {
  it.each([
    ["ZH", "zh-CN", "zh"],
    ["EN", "en-US", "en"],
    ["DE", "de-DE", "en"],
    ["JA", "ja-JP", "en"],
    ["KO", "ko-KR", "en"],
    ["PT", "pt-BR", "en"],
    ["VI", "vi-VN", "en"],
  ] as const)("%s 统一投影到界面和提示词资源语言", (app_language, locale, prompt_language) => {
    expect(resolve_app_locale(app_language)).toBe(locale);
    expect(resolve_prompt_template_language(app_language)).toBe(prompt_language);
  });

  it("未知设置语言回退中文并兼容合法值大小写", () => {
    expect(normalize_app_language(" en ")).toBe("EN");
    expect(normalize_app_language("de")).toBe("DE");
    expect(normalize_app_language("unknown")).toBe("ZH");
  });

  it.each([
    [["zh-TW"], "ZH"],
    [["  zH-hAnT-tW  "], "ZH"],
    [["de-AT"], "DE"],
    [["en-GB", "ja-JP"], "EN"],
    [["fr-FR", "ja-JP"], "JA"],
    [["ko-KR", "ja-JP"], "KO"],
    [["pt"], "PT"],
    [["pt-BR"], "PT"],
    [["pt-AO"], "PT"],
    [["pt-PT"], "PT"],
    [["vi"], "VI"],
    [["vi-VN"], "VI"],
    [["fr-FR"], "EN"],
    [[], "EN"],
  ] as const)("系统偏好 %j 选择应用语言 %s", (preferred_languages, language) => {
    expect(resolve_system_app_language(preferred_languages)).toBe(language);
  });

  it.each([
    ["zh-CN", ["zh-CN"]],
    ["en-US", ["en-US"]],
    ["ja-JP", ["ja-JP", "en-US"]],
    ["ko-KR", ["ko-KR", "en-US"]],
    ["de-DE", ["de-DE", "en-US"]],
    ["pt-BR", ["pt-BR", "en-US"]],
    ["vi-VN", ["vi-VN", "en-US"]],
  ] as const)("语言 %s 解析覆盖层候选顺序为 %j", (locale, expected) => {
    expect(resolve_overlay_locales(locale)).toEqual(expected);
  });
});
