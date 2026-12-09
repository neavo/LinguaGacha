import { describe, expect, it } from "vitest";
import {
  build_app_table_box_selection_change,
  build_app_table_click_selection_change,
  build_app_table_context_selection_change,
  build_app_table_select_all_selection_change,
  normalize_app_table_selection_state,
  resolve_app_table_target_row_ids,
} from "./app-table-selection";

const ordered = ["a", "b", "c", "d"];
const initial = { selected_row_ids: ["b"], active_row_id: "b", anchor_row_id: "b" };

describe("app table selection", () => {
  it("归一化选区、范围点击、上下文目标、框选与全选保持一致的活动行与锚点", () => {
    expect(
      normalize_app_table_selection_state(
        { selected_row_ids: ["b", "b", "missing"], active_row_id: "missing", anchor_row_id: "b" },
        ordered,
      ),
    ).toEqual({ selected_row_ids: ["b"], active_row_id: null, anchor_row_id: "b" });

    expect(
      build_app_table_click_selection_change({
        selection_mode: "multiple",
        ordered_row_ids: ordered,
        current_state: initial,
        target_row_id: "d",
        extend: false,
        range: true,
      }),
    ).toEqual({ selected_row_ids: ["b", "c", "d"], active_row_id: "d", anchor_row_id: "b" });

    expect(resolve_app_table_target_row_ids("b", ["a", "b"], "multiple")).toEqual(["a", "b"]);
    expect(resolve_app_table_target_row_ids("c", ["a", "b"], "multiple")).toEqual(["c"]);
    expect(resolve_app_table_target_row_ids("b", ["a", "b"], "single")).toEqual(["b"]);
    expect(resolve_app_table_target_row_ids("b", ["a", "b"], "none")).toEqual(["b"]);
    expect(
      build_app_table_context_selection_change({
        selection_mode: "multiple",
        current_state: initial,
        target_row_id: "b",
      }),
    ).toEqual(initial);
    expect(
      build_app_table_box_selection_change({ current_state: initial, next_row_ids: ["c", "d"] }),
    ).toEqual({
      selected_row_ids: ["c", "d"],
      active_row_id: "d",
      anchor_row_id: "c",
    });
    expect(
      build_app_table_select_all_selection_change({
        ordered_row_ids: ordered,
        current_state: initial,
      }),
    ).toEqual({ selected_row_ids: ordered, active_row_id: "b", anchor_row_id: "b" });
  });
});
