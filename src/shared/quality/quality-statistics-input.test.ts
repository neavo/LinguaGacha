import { describe, expect, it } from "vitest";
import { prepare_quality_statistics_task_input } from "./quality-statistics-input";
import { run_quality_statistics_task_sync } from "./quality-statistics";

describe("prepare_quality_statistics_task_input", () => {
  it("按规则槽位选择源/译字段并执行正则编译校验", () => {
    const item = { src: "HP +10", dst: "生命值 +10", name_src: "Alice", name_dst: "艾丽丝" };
    const glossary = prepare_quality_statistics_task_input({
      rule_key: "glossary",
      entries: [{ entry_id: "hp", src: "HP" }],
      items: [item],
    });
    const post = prepare_quality_statistics_task_input({
      rule_key: "post_replacement",
      entries: [{ entry_id: "hp", src: "生命值", regex: false }],
      items: [item],
    });
    expect(glossary.text_source).toBe("src");
    expect(glossary.text_groups[0]?.map((p) => p.text)).toEqual(["HP +10", "Alice"]);
    expect(post.text_source).toBe("dst");
    expect(post.text_groups[0]?.map((p) => p.text)).toEqual(["生命值 +10"]);

    expect(() =>
      prepare_quality_statistics_task_input({
        rule_key: "pre_replacement",
        entries: [{ entry_id: "invalid", src: "(", dst: "x", regex: true }],
        items: [],
      }),
    ).toThrow("Quality rule regex is invalid.");
  });

  it("替换规则按正文逐行统计并排除资源引用和姓名，文本保护正文逐行而姓名整段", () => {
    for (const rule_key of ["pre_replacement", "post_replacement"] as const) {
      const input = prepare_quality_statistics_task_input({
        rule_key,
        entries: [
          { entry_id: "name", src: "Alice", dst: "Alicia", regex: false },
          { entry_id: "colon", src: ":", dst: "：", regex: false },
          { entry_id: "body", src: "正文", dst: "目标", regex: false },
          { entry_id: "anchored", src: "^JK", dst: "X", regex: true },
          { entry_id: "cross", src: "A\nB", dst: "X", regex: false },
        ],
        items: [
          {
            src: "正文 https://example.com/Alice\nJK\nA\nB",
            dst: "正文 https://example.com/Alice\nJK\nA\nB",
            name_src: "Alice",
            name_dst: "Alice",
          },
        ],
      });
      expect(run_quality_statistics_task_sync(input).hits_by_entry_id).toEqual({
        name: 0,
        colon: 0,
        body: 1,
        anchored: 1,
        cross: 0,
      });
    }

    const preserve = prepare_quality_statistics_task_input({
      rule_key: "text_preserve",
      entries: [{ entry_id: "cross", src: "<A\\nB>" }],
      items: [{ src: "<A\nB>正文" }, { src: "正文", name_src: "Alice<A\nB>" }],
    });
    expect(run_quality_statistics_task_sync(preserve)).toEqual({
      hits_by_entry_id: { cross: 1 },
      example_item_indexes_by_entry_id: { cross: [1] },
    });
  });

  it("保护统计可匹配包住引用的结构，同时排除引用内部和临时编号", () => {
    const input = prepare_quality_statistics_task_input({
      rule_key: "text_preserve",
      entries: [
        { entry_id: "uri", src: "https" },
        { entry_id: "token", src: "lg-uri" },
        { entry_id: "digit", src: "\\d+" },
        { entry_id: "bracket", src: "\\[[^\\]]+\\]" },
      ],
      items: [{ src: "[https://example.com/123]", name_src: "https://example.com/456" }],
    });
    expect(run_quality_statistics_task_sync(input).hits_by_entry_id).toEqual({
      uri: 0,
      token: 0,
      digit: 0,
      bracket: 1,
    });
  });
});
