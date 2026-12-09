import { describe, expect, it } from "vitest";
import {
  apply_project_item_field_patch,
  apply_project_item_manual_update,
  build_project_item_field_patch,
  normalize_project_item_field_patch,
} from "./project-item-update";

const BASE = { dst: "旧译文", name_dst: "旧译名", status: "NONE" };

describe("project-item-update", () => {
  it("收窄可写字段、拒绝坏状态/姓名数组，并按实际差异构造和应用 patch", () => {
    expect(
      normalize_project_item_field_patch({
        dst: "新译文",
        name_dst: "新译名",
        status: "PROCESSED",
        src: "不能写回",
      }),
    ).toEqual({ dst: "新译文", name_dst: "新译名", status: "PROCESSED" });

    for (const bad of [null, { status: "BROKEN" }, { name_dst: ["数组"], dst: "译文" }]) {
      expect(normalize_project_item_field_patch(bad)).toBeNull();
    }

    expect(build_project_item_field_patch(BASE, { ...BASE })).toBeNull();
    expect(
      build_project_item_field_patch(BASE, {
        dst: "新译文",
        name_dst: "旧译名",
        status: "PROCESSED",
      }),
    ).toEqual({
      dst: "新译文",
      status: "PROCESSED",
    });
    expect(apply_project_item_field_patch(BASE, { name_dst: "旧译名" })).toBeNull();
    expect(apply_project_item_field_patch(BASE, { name_dst: "新译名" })).toEqual({
      ...BASE,
      name_dst: "新译名",
    });
  });

  it("手动编辑改变正文或译名自动置 PROCESSED，空/同值无变化，显式状态覆盖默认状态", () => {
    expect(
      apply_project_item_manual_update({ ...BASE, name_dst: null }, { name_dst: "" }),
    ).toBeNull();
    expect(apply_project_item_manual_update(BASE, { dst: BASE.dst })).toBeNull();
    expect(apply_project_item_manual_update(BASE, {})).toBeNull();

    expect(apply_project_item_manual_update(BASE, { dst: "" })).toEqual({
      ...BASE,
      dst: "",
      status: "PROCESSED",
    });
    expect(apply_project_item_manual_update(BASE, { name_dst: "新译名" })).toEqual({
      ...BASE,
      name_dst: "新译名",
      status: "PROCESSED",
    });
    expect(
      apply_project_item_manual_update(
        { ...BASE, dst: "", name_dst: null },
        { status: "PROCESSED" },
      ),
    ).toEqual({
      ...BASE,
      dst: "",
      name_dst: null,
      status: "PROCESSED",
    });
    expect(
      apply_project_item_manual_update(BASE, { dst: "新译文", status: "EXCLUDED" }),
    ).toMatchObject({
      dst: "新译文",
      status: "EXCLUDED",
    });
  });
});
