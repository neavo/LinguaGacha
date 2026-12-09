import { describe, expect, it } from "vitest";
import {
  PRESERVE_RESULT_REFRESH,
  REBUILD_RESULT_REFRESH,
  create_result_refresh,
  create_result_snapshot,
  is_result_refresh_ready,
  materialize_result_snapshot,
  reconcile_result_snapshot,
} from "./snapshot";

describe("result snapshot", () => {
  it("PRESERVE 只剪除失效 id，REBUILD 按事实源重建并物化有序条目", () => {
    const previous_snapshot = create_result_snapshot({
      applied_query: { keyword: "a" },
      ordered_ids: ["a", "b"],
    });
    const current_snapshot = create_result_snapshot({
      applied_query: { keyword: "a" },
      ordered_ids: ["a", "c"],
    });

    expect(
      reconcile_result_snapshot({
        previous_snapshot,
        current_snapshot,
        valid_id_set: new Set(["a", "c"]),
        refresh_policy: PRESERVE_RESULT_REFRESH,
      }).ordered_ids,
    ).toEqual(["a"]);

    const rebuilt = reconcile_result_snapshot({
      previous_snapshot,
      current_snapshot,
      valid_id_set: new Set(["a", "c"]),
      refresh_policy: REBUILD_RESULT_REFRESH,
    });
    expect(
      materialize_result_snapshot({
        snapshot: rebuilt,
        item_by_id: new Map([
          ["a", { label: "旧条目" }],
          ["c", { label: "新条目" }],
        ]),
      }),
    ).toEqual([{ label: "旧条目" }, { label: "新条目" }]);
  });

  it("重建请求仅在同项目达到目标 revision 后才可消费", () => {
    const request = create_result_refresh({
      policy: REBUILD_RESULT_REFRESH,
      source: { projectPath: "E:/demo/sample.lg", section: "quality", revision: 3 },
    });
    expect(
      is_result_refresh_ready({
        request,
        current_source_checkpoint: { projectPath: "E:/demo/sample.lg", sections: { quality: 2 } },
      }),
    ).toBe(false);
    expect(
      is_result_refresh_ready({
        request,
        current_source_checkpoint: { projectPath: "E:/demo/other.lg", sections: { quality: 10 } },
      }),
    ).toBe(false);
    expect(
      is_result_refresh_ready({
        request,
        current_source_checkpoint: { projectPath: "E:/demo/sample.lg", sections: { quality: 3 } },
      }),
    ).toBe(true);
  });
});
