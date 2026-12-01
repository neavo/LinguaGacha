import { expect, it } from "vitest";
import { normalize_text_preserve_mode } from "./quality-kind";

it("文本保护模式兼容历史大小写并尊重调用方默认值", () => {
  expect(normalize_text_preserve_mode(" CUSTOM ")).toBe("custom");
  expect(normalize_text_preserve_mode("unknown", "smart")).toBe("smart");
});
