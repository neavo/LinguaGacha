import { describe, expect, it } from "vitest";
import { move_ordered_ids, type ReorderTarget } from "./reorder";

describe("app table reorder", () => {
  it("向目标、首尾移动保留组内与剩余顺序，不修改原数组并处理全选与空选区", () => {
    const ordered = ["a", "b", "c", "d", "e"];
    const target_cases: [ReorderTarget, string[]][] = [
      ["top", ["a", "c", "b", "d", "e"]],
      ["bottom", ["b", "d", "e", "a", "c"]],
      [{ id: "b" }, ["a", "c", "b", "d", "e"]],
      [{ id: "d" }, ["b", "d", "a", "c", "e"]],
      [{ id: "a" }, ["a", "b", "c", "d", "e"]],
    ];
    for (const [target, expected] of target_cases) {
      expect(move_ordered_ids({ ordered_ids: ordered, moving_ids: ["c", "a"], target })).toEqual(
        expected,
      );
    }
    expect(ordered).toEqual(["a", "b", "c", "d", "e"]);

    const edge_cases: [string[], ReorderTarget, string[]][] = [
      [["d", "b"], "bottom", ["a", "c", "b", "d"]],
      [["a", "b"], "top", ["a", "b", "c", "d"]],
      [["c", "d"], "bottom", ["a", "b", "c", "d"]],
      [["d", "c", "b", "a"], "top", ["a", "b", "c", "d"]],
      [[], "bottom", ["a", "b", "c", "d"]],
    ];
    for (const [moving_ids, target, expected] of edge_cases) {
      expect(move_ordered_ids({ ordered_ids: ["a", "b", "c", "d"], moving_ids, target })).toEqual(
        expected,
      );
    }
  });
});
