import { describe, expect, it } from "vitest";
import type { ItemTextGroup } from "../item-text";
import { run_quality_statistics_task_sync } from "./quality-statistics";

const groups = (items: string[][]): ItemTextGroup[] =>
  items.map((g) => g.map((text, i) => ({ field: i === 0 ? "src" : "name_src", text })));

describe("run_quality_statistics_task_sync", () => {
  it("按 item 去重统计字面量与正则命中，并确定性抽样最多两个示例", () => {
    const result = run_quality_statistics_task_sync({
      rules: [
        { entry_id: "strasse", pattern: "STRASSE", pattern_kind: "literal", case_sensitive: false },
        { entry_id: "aba", pattern: "aba", pattern_kind: "literal", case_sensitive: true },
        { entry_id: "regex", pattern: "^foo\\d+$", pattern_kind: "regex", case_sensitive: false },
        { entry_id: "miss", pattern: "absent", pattern_kind: "literal", case_sensitive: true },
      ],
      text_groups: groups([["Die Straße ababa", "Straße aba"], ["foo42"], ["none"]]),
    });
    expect(result).toEqual({
      hits_by_entry_id: { strasse: 1, aba: 1, regex: 1, miss: 0 },
      example_item_indexes_by_entry_id: { strasse: [0], aba: [0], regex: [1], miss: [] },
    });

    const input = {
      rules: [
        {
          entry_id: "term",
          pattern: "术语",
          pattern_kind: "literal" as const,
          case_sensitive: true,
        },
      ],
      text_groups: groups(Array.from({ length: 20 }, (_, i) => [`第${i}处术语`])),
    };
    const first = run_quality_statistics_task_sync(input);
    expect(first.hits_by_entry_id.term).toBe(20);
    expect(first.example_item_indexes_by_entry_id.term).toHaveLength(2);
    expect(first.example_item_indexes_by_entry_id.term).toEqual(
      run_quality_statistics_task_sync(input).example_item_indexes_by_entry_id.term,
    );
  });

  it("非法正则令统计失败", () => {
    expect(() =>
      run_quality_statistics_task_sync({
        rules: [{ entry_id: "broken", pattern: "(", pattern_kind: "regex", case_sensitive: false }],
        text_groups: groups([["foo"]]),
      }),
    ).toThrow();
  });
});
