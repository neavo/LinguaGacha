import { describe, expect, it } from "vitest";
import {
  collect_text_resource_references,
  project_text_resource_references,
  remove_text_resource_references,
  restore_text_resource_references,
  transform_projected_text_resource_references,
} from "./text-resource-reference";

describe("text-resource-reference", () => {
  it("按优先级识别 data URI、URI（保留内嵌配对括号）与资源路径，忽略裸扩展名和假 scheme", () => {
    const base64 = "data:image/png;base64,AAABBB==";
    const text = `${base64} （https://example.com/a_(1).png?s=2#c） bg\\scene.WEBP 资源/图.png cover.avif archive.tar.gz`;
    expect(collect_text_resource_references(text).map((r) => r.value)).toEqual([
      base64,
      "https://example.com/a_(1).png?s=2#c",
      "bg\\scene.WEBP",
      "资源/图.png",
      "cover.avif",
      "archive.tar.gz",
    ]);
    expect(remove_text_resource_references("请看（https://example.com/a_(1).png）。")).toBe(
      "请看（）。",
    );
    expect(
      collect_text_resource_references(
        "AAAAABBBBBCCCCCDDDD 支持 .json chapter:one demo.mp3backup demo.mp3后缀",
      ),
    ).toEqual([]);
  });

  it("扁平序号投影避开已有 token，精确恢复不串前缀且不二次展开，局部转换跳过占位符", () => {
    const p1 = project_text_resource_references(
      "literal lg-uri/0 https://example.com image.png",
      0,
    );
    expect(p1.text).toBe("literal lg-uri/0 lg-uri/1 lg-uri/2");
    expect(restore_text_resource_references(p1.text, p1.mappings)).toBe(
      "literal lg-uri/0 https://example.com image.png",
    );

    expect(
      restore_text_resource_references("lg-uri/10 lg-uri/1", [
        { token: "lg-uri/1", value: "one.png" },
      ]),
    ).toBe("lg-uri/10 one.png");
    expect(
      restore_text_resource_references("lg-uri/0 lg-uri/1", [
        { token: "lg-uri/0", value: "literal-lg-uri/1.txt" },
        { token: "lg-uri/1", value: "actual.png" },
      ]),
    ).toBe("literal-lg-uri/1.txt actual.png");
    expect(
      transform_projected_text_resource_references(
        "before lg-uri/0 after",
        [{ token: "lg-uri/0", value: "https://example.com" }],
        (v) => v.toUpperCase(),
      ),
    ).toBe("BEFORE lg-uri/0 AFTER");
  });
});
