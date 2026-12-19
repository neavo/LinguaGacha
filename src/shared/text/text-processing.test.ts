import { expect, it } from "vitest";
import { read_text_processing_config } from "./text-processing";

it("执行快照只校验目标语言，区分预过滤专用的 `ALL` 与未知语言", () => {
  expect(
    read_text_processing_config({ source_language: "unknown", target_language: " zh-hant " }),
  ).toEqual({ target_language: "ZH-HANT" });
  expect(() => read_text_processing_config({ target_language: "all" })).toThrowError(
    expect.objectContaining({ code: "language.unsupported_all_target_language" }),
  );
  expect(() => read_text_processing_config({ target_language: "unknown" })).toThrowError(
    expect.objectContaining({ code: "language.invalid_target_language" }),
  );
});
