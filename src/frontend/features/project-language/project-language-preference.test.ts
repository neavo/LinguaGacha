import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_LANGUAGE_SETTINGS } from "@domain/project-settings";
import {
  PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
  read_project_language_preference,
  save_project_language_preference,
} from "./project-language-preference";

describe("project-language-preference", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
  });

  it("只持久化两个语言字段并可恢复", () => {
    save_project_language_preference({
      source_language: "ALL",
      target_language: "ZH-HANT",
      extra: "x",
    } as never);
    const expected = { source_language: "ALL", target_language: "ZH-HANT" };
    expect(
      JSON.parse(window.localStorage.getItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY)!),
    ).toEqual(expected);
    expect(read_project_language_preference()).toEqual(expected);
  });

  it("损坏数据、单个非法字段与存储不可用均安全降级", () => {
    localStorage.setItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY, "{");
    expect(read_project_language_preference()).toEqual(DEFAULT_PROJECT_LANGUAGE_SETTINGS);
    expect(localStorage.getItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY)).toBe("{");

    localStorage.setItem(
      PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ source_language: 1, target_language: "zh-hant" }),
    );
    expect(read_project_language_preference()).toEqual({
      source_language: DEFAULT_PROJECT_LANGUAGE_SETTINGS.source_language,
      target_language: "ZH-HANT",
    });

    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("unavailable");
    });
    expect(read_project_language_preference()).toEqual(DEFAULT_PROJECT_LANGUAGE_SETTINGS);
    expect(() => save_project_language_preference(DEFAULT_PROJECT_LANGUAGE_SETTINGS)).not.toThrow();
  });
});
