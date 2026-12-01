import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_PROJECT_LANGUAGE_SETTINGS } from "@domain/project-settings";
import {
  PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
  read_project_language_preference,
  save_project_language_preference,
} from "./project-language-preference";

describe("新建工程语言偏好", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
  });

  it("损坏的偏好恢复默认值，读取时保留原记录", () => {
    localStorage.setItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY, "{");
    expect(read_project_language_preference()).toEqual(DEFAULT_PROJECT_LANGUAGE_SETTINGS);
    expect(localStorage.getItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY)).toBe("{");
  });

  it("分别恢复两个语言，单个无效字段沿用默认值", () => {
    localStorage.setItem(
      PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ source_language: 1, target_language: "zh-hant" }),
    );
    expect(read_project_language_preference()).toEqual({
      source_language: DEFAULT_PROJECT_LANGUAGE_SETTINGS.source_language,
      target_language: "ZH-HANT",
    });
  });

  it("保存后可恢复，且只持久化两个语言字段", () => {
    const languages = {
      source_language: "ALL",
      target_language: "ZH-HANT",
      extra: "ignored",
    } as const;
    save_project_language_preference(languages);

    const expected = { source_language: "ALL", target_language: "ZH-HANT" };
    expect(
      JSON.parse(window.localStorage.getItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY)!),
    ).toEqual(expected);
    expect(read_project_language_preference()).toEqual(expected);
  });

  it("存储访问被拒绝时读取和保存均降级", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("storage unavailable");
    });

    expect(read_project_language_preference()).toEqual(DEFAULT_PROJECT_LANGUAGE_SETTINGS);
    expect(() => save_project_language_preference(DEFAULT_PROJECT_LANGUAGE_SETTINGS)).not.toThrow();
  });
});
