import { describe, expect, it } from "vitest";
import {
  are_quality_rule_entry_ids_equal,
  can_reorder_quality_rule_entries,
  order_quality_rule_entries_by_id,
  resolve_quality_rule_boolean_menu_state,
  resolve_quality_rule_insert_after_entry_id,
} from "./quality-rule-selection";

describe("quality-rule-selection", () => {
  it("仅在完整无过滤且可写时开放重排，并按目标 ID 顺序投影条目", () => {
    expect(are_quality_rule_entry_ids_equal(["a", "b"], ["a", "b"])).toBe(true);
    expect(are_quality_rule_entry_ids_equal(["a", "b"], ["b", "a"])).toBe(false);
    expect(
      order_quality_rule_entries_by_id(
        ["a", "b", "c"].map((entry_id) => ({ entry_id })),
        ["c", "a", "b"],
      ).map((e) => e.entry_id),
    ).toEqual(["c", "a", "b"]);

    const cases = [
      [{ readonly: false, has_active_query: false, visible_entry_ids: ["a", "b"] }, true],
      [{ readonly: true, has_active_query: false, visible_entry_ids: ["a", "b"] }, false],
      [{ readonly: false, has_active_query: true, visible_entry_ids: ["a", "b"] }, false],
      [{ readonly: false, has_active_query: false, visible_entry_ids: ["a"] }, false],
      [{ readonly: false, has_active_query: false, visible_entry_ids: ["b", "a"] }, false],
    ] as const;
    for (const [input, expected] of cases) {
      expect(can_reorder_quality_rule_entries({ ...input, ordered_entry_ids: ["a", "b"] })).toBe(
        expected,
      );
    }
  });

  it("解析有效插入锚点，批量布尔菜单区分统一与混合状态", () => {
    const valid = new Set(["a", "c"]);
    expect(resolve_quality_rule_insert_after_entry_id("missing", ["a", "b", "c"], valid)).toBe("c");
    expect(resolve_quality_rule_insert_after_entry_id("a", ["c"], valid)).toBe("a");

    const entry_by_id = new Map([
      ["a", { enabled: true }],
      ["b", { enabled: false }],
    ]);
    const resolve = (ids: string[]) =>
      resolve_quality_rule_boolean_menu_state({
        entry_by_id,
        target_entry_ids: ids,
        pick_value: (e) => e.enabled,
      });
    expect(resolve(["a"])).toBe("enabled");
    expect(resolve(["b"])).toBe("disabled");
    expect(resolve(["a", "missing", "b"])).toBe("mixed");
  });
});
