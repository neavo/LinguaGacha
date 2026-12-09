import { describe, expect, it } from "vitest";

import { parse_markdown_v2_document } from "./md-v2-document";

const rebuild = (units: ReturnType<typeof parse_markdown_v2_document>["units"]) =>
  units.map((unit) => unit.before + unit.src + unit.after).join("");

describe("Markdown V2 document", () => {
  it("空白文档与混合换行容器块保持无损布局及单调不重叠坐标", () => {
    for (const blank of ["", "   \t", "\n"]) {
      expect(parse_markdown_v2_document(blank).units).toEqual([
        expect.objectContaining({
          kind: "document",
          before: blank,
          src: "",
          after: "",
          rule_skipped: true,
        }),
      ]);
    }

    const text = "# 标题\r\n\r\n> 第一行\n> 第二行\r\n\r\n- 项目一\n  - 项目二\n\n尾段\n";
    const doc = parse_markdown_v2_document(text);
    expect(
      doc.units.map(({ kind, src, before, after, start_line }) => ({
        kind,
        src,
        before,
        after,
        start_line,
      })),
    ).toEqual([
      { kind: "heading", src: "# 标题", before: "", after: "", start_line: 0 },
      {
        kind: "paragraph",
        src: "第一行\n> 第二行",
        before: "\r\n\r\n> ",
        after: "",
        start_line: 2,
      },
      { kind: "paragraph", src: "项目一", before: "\r\n\r\n- ", after: "", start_line: 5 },
      { kind: "paragraph", src: "项目二", before: "\n  - ", after: "", start_line: 6 },
      { kind: "paragraph", src: "尾段", before: "\n\n", after: "\n", start_line: 8 },
    ]);
    expect(rebuild(doc.units)).toBe(text);

    const ordered = parse_markdown_v2_document(
      "标题\n===\n\n1. 一\n2. 二\n\n> 引用\n\n```\ncode\n```\n",
    );
    for (const [index, unit] of ordered.units.entries()) {
      expect(unit.end_offset).toBeGreaterThanOrEqual(unit.start_offset);
      if (index > 0)
        expect(unit.start_offset).toBeGreaterThanOrEqual(ordered.units[index - 1]!.end_offset);
    }
    expect(new Set(ordered.units.map((u) => u.start_line)).size).toBe(ordered.units.length);
  });

  it("按块规则跳过非正文结构与无 alt 图片，保留表格、alt、链接与 data URI", () => {
    const yaml_text = [
      "---",
      "title: demo",
      "---",
      "",
      "| A | B |",
      "| - | - |",
      "| 甲 | 乙 |",
      "",
      "~~~ts",
      "const value = 1;",
      "~~~",
      "",
      "<div>原文</div>",
      "",
      "***",
      "",
      "[ref]: https://example.com",
    ].join("\n");
    const yaml_doc = parse_markdown_v2_document(yaml_text);
    expect(yaml_doc.units.map((u) => [u.kind, u.rule_skipped])).toEqual([
      ["yaml", true],
      ["table", false],
      ["code", true],
      ["html", true],
      ["thematicBreak", true],
      ["definition", true],
    ]);
    expect(rebuild(yaml_doc.units)).toBe(yaml_text);

    expect(
      parse_markdown_v2_document('+++\ntitle = "demo"\n+++\n\n正文').units.map((u) => [
        u.kind,
        u.rule_skipped,
      ]),
    ).toEqual([
      ["toml", true],
      ["paragraph", false],
    ]);

    const data_uri = "data:image/png;base64,AAABBB";
    const media_text = `![](empty.png)\n\n![插图](cover.png) 与 [说明](guide.md) ![图](${data_uri})\n\n[ref]: assets/manual.pdf\n\n![引用图][ref]`;
    const media_doc = parse_markdown_v2_document(media_text);
    expect(media_doc.units.slice(0, 2).map((u) => u.rule_skipped)).toEqual([true, false]);
    expect(media_doc.units[1]?.src).toContain(data_uri);
    expect(rebuild(media_doc.units)).toBe(media_text);
  });
});
