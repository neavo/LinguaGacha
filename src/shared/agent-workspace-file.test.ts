import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  encode_agent_workspace_path,
  is_agent_file_href,
  local_path_to_file_url,
  resolve_agent_file_href,
  resolve_agent_text_format,
} from "./agent-workspace-file";

describe("Agent 文件链接", () => {
  it("本机路径在 file URL 中无损往返、拒绝相对/恶意路径，并按段编码工作区路径", () => {
    for (const [p, windows] of [
      ["E:\\My Game#1\\中文 a%20b.md", true],
      ["\\\\server\\share\\子目录\\a%#.md", true],
      ["/Users/a/My #1/中文 a%20b?.md", false],
    ] as const) {
      expect(fileURLToPath(local_path_to_file_url(p)!, { windows })).toBe(p);
    }
    expect(local_path_to_file_url("E:/")).toBe("file:///E:/");
    expect(local_path_to_file_url("\\\\host#other\\share\\a.md")).toBeNull();
    expect(local_path_to_file_url("relative/foo.txt")).toBeNull();
    expect(encode_agent_workspace_path("uploads/a #%.md")).toBe("uploads/a%20%23%25.md");
  });

  it("解析相对文件/锚点/外部 file URL，分类入口与文本格式并拒绝越界和损坏编码", () => {
    const doc = "file:///D:/Output/reports/check.md";
    expect(resolve_agent_file_href("../b.md", doc)).toBe("file:///D:/Output/b.md");
    expect(resolve_agent_file_href("#sec", doc)).toBe(`${doc}#sec`);
    expect(resolve_agent_file_href("file:///D:/Output/a b.md", "work/report.md")).toBe(
      "file:///D:/Output/a%20b.md",
    );
    expect(resolve_agent_file_href("../结果%20%23%2523.MD#结论", "work/reports/check.md")).toBe(
      "work/%E7%BB%93%E6%9E%9C%20%23%2523.MD#结论",
    );

    for (const [href, local] of [
      ["work/report.md", true],
      ["FILE://server/share/report.md", true],
      ["https://example.com", false],
      ["//example.com/report.md", false],
      ["#sec", false],
    ] as const) {
      expect(is_agent_file_href(href)).toBe(local);
    }

    for (const [href, fmt] of [
      ["work/%E6%8A%A5%E5%91%8A.MARKDOWN#结论", "markdown"],
      ["work/data.JSON?v=1#r", "json"],
      ["work/data.%6asonl#r", "jsonl"],
      ["work/report.pdf", null],
      ["work/bad%ZZ.json", null],
    ] as const) {
      expect(resolve_agent_text_format(href)).toBe(fmt);
    }

    for (const bad of [
      "../../outside.md",
      "/outside.md",
      "C:/report.md",
      "%2e%2e/%2e%2e/outside.md",
      "%00.md",
      "bad%ZZ.md",
    ]) {
      expect(() => resolve_agent_file_href(bad, "work/report.md")).toThrow();
    }
  });
});
