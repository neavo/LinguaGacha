import { describe, expect, it } from "vitest";
import { Check } from "typebox/value";
import {
  build_project_item_persistent_records,
  build_project_item_public_record,
  collect_project_item_missing_public_fields,
  create_item,
  normalize_project_item_public_record,
  PROJECT_ITEM_PUBLIC_SCHEMA,
  PROJECT_ITEM_WRITE_SCHEMA,
} from "./item";

describe("条目数据契约", () => {
  it("Schema 拒绝旧失败状态、姓名数组与非 JSON 私有字段，公开条目要求带身份", () => {
    const draft = create_item({ extra_field: { slots: [{ value: [null, true, 1, "正文"] }] } });
    expect(Check(PROJECT_ITEM_WRITE_SCHEMA, draft)).toBe(true);
    expect(Check(PROJECT_ITEM_PUBLIC_SCHEMA, build_project_item_public_record(draft))).toBe(false);

    const record = build_project_item_public_record({
      ...draft,
      id: 1,
      name_src: "原名",
      name_dst: "译名",
    });
    expect(Check(PROJECT_ITEM_PUBLIC_SCHEMA, record)).toBe(true);
    expect(normalize_project_item_public_record(record)).toEqual(record);

    expect(Check(PROJECT_ITEM_PUBLIC_SCHEMA, { ...record, status: "ERROR" })).toBe(false);
    expect(Check(PROJECT_ITEM_WRITE_SCHEMA, { ...draft, status: "ERROR" })).toBe(false);
    expect(Check(PROJECT_ITEM_WRITE_SCHEMA, { ...draft, name_src: ["姓名"] })).toBe(false);

    for (const invalid of [
      { ...record, name_src: ["姓名"] },
      { ...record, name_dst: ["译名"] },
      { ...record, extra_field: { bad: Number.NaN } },
    ]) {
      expect(Check(PROJECT_ITEM_PUBLIC_SCHEMA, invalid)).toBe(false);
      expect(normalize_project_item_public_record(invalid)).toBeNull();
    }
  });

  it("归一存储字段、剥离旧字段、诊断缺项，并按主键排序转换回数据库记录", () => {
    const item = create_item({
      id: 5,
      src: 123,
      name_src: "名",
      file_type: "BROKEN",
      file_path: "script.json",
      status: "BROKEN",
      row: 1.8,
      retry_count: 3,
      text_type: "RPGMAKER",
    });
    expect(item).toEqual({
      id: 5,
      src: "123",
      dst: "",
      name_src: "名",
      name_dst: null,
      extra_field: "",
      tag: "",
      row: 1,
      file_type: "NONE",
      file_path: "script.json",
      status: "NONE",
    });
    const pub = build_project_item_public_record(item);
    expect(pub).not.toHaveProperty("retry_count");
    expect(pub).not.toHaveProperty("text_type");

    const { dst: _dst, ...incomplete } = item;
    expect(collect_project_item_missing_public_fields(incomplete)).toEqual(["dst"]);
    expect(normalize_project_item_public_record(item)).toMatchObject({ item_id: 5, row_number: 1 });

    const records = build_project_item_persistent_records({
      "2": build_project_item_public_record(create_item({ id: 2, row: 20 })),
      "1": build_project_item_public_record(create_item({ id: 1, row: 10 })),
    });
    expect(records.map((r) => [r.id, r.row])).toEqual([
      [1, 10],
      [2, 20],
    ]);
    expect(records[0]).not.toHaveProperty("item_id");
  });
});
