import { describe, expect, it } from "vitest";
import {
  normalize_project_expected_section_revisions,
  normalize_translation_item_patches,
  require_project_expected_section_revisions,
} from "./project-write-request";

describe("project write request", () => {
  it("严格校验非负整数 revision map 并拒绝缺失或非法值", () => {
    expect(normalize_project_expected_section_revisions({ items: 2 })).toEqual({ items: 2 });
    expect(() => require_project_expected_section_revisions(undefined)).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    for (const invalid of ["2", "1.8", 1.8, -1, NaN, Infinity, null]) {
      expect(() => normalize_project_expected_section_revisions({ items: invalid })).toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
  });

  it("收窄翻译补丁并拒绝旧字段或姓名数组", () => {
    expect(
      normalize_translation_item_patches([
        { item_id: 1, dst: "译文", name_dst: "", status: "PROCESSED" },
        { item_id: 2, name_dst: null },
      ]),
    ).toEqual([
      { item_id: 1, patch: { dst: "译文", name_dst: "", status: "PROCESSED" } },
      { item_id: 2, patch: { name_dst: null } },
    ]);
    expect(() =>
      normalize_translation_item_patches([{ item_id: 1, name_dst: ["旧数组"] }]),
    ).toThrow(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: { reason: "invalid_translation_name_dst", item_id: 1 },
      }),
    );
    expect(() => normalize_translation_item_patches([{ id: 1, dst: "旧契约" }])).toThrow(
      expect.objectContaining({ code: "runtime.internal_invariant" }),
    );
  });
});
