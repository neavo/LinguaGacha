import { expect, it } from "vitest";
import { GenericFormat } from "./generic-format";
import { write_zip } from "../../../test/zip-fixture";

const format = new GenericFormat();

it("通用包固定坐标读写回，保留私有字段、独立姓名写回并支持空数组", async () => {
  const records = [
    { message: "ようこそ", name: "受付", locator: { record: 17 }, names: ["private"] },
    { message: "開始", locator: ["menu", 2], names: ["private"] },
    { message: "続行" },
  ];
  const content = write_zip(new Map([["items.json", JSON.stringify(records)]]));
  const items = await format.read_from_stream(content, "abc.generic");
  expect(items.map((i) => [i.row, i.src, i.name_src, i.file_type, i.file_path])).toEqual([
    [0, "ようこそ", "受付", "GENERIC", "abc.generic"],
    [1, "開始", null, "GENERIC", "abc.generic"],
    [2, "続行", null, "GENERIC", "abc.generic"],
  ]);
  expect(
    JSON.parse(
      await format.render_text(
        content,
        [
          { ...items[0]!, status: "PROCESSED", dst: "", name_dst: "接待" },
          { ...items[1]!, status: "EXCLUDED", dst: "未采用", name_dst: "菜单" },
          { ...items[2]!, dst: "未确认" },
        ],
        "abc.generic",
      ),
    ),
  ).toEqual([
    { ...records[0], message: "", name: "接待" },
    { ...records[1], name: "菜单" },
    records[2],
  ]);

  const empty = write_zip(new Map([["items.json", "[]"]]));
  expect(await format.read_from_stream(empty, "empty.generic")).toEqual([]);
  expect(await format.render_text(empty, [], "empty.generic")).toBe("[]");
});

it("坏记录、缺失固定入口与损坏 UTF-8 均按结构错误拒绝", async () => {
  const invalid_zips = [
    ...[{}, [null], [{ message: 3 }], [{ message: "valid" }, { message: "bad", name: null }]].map(
      (records) => write_zip(new Map([["items.json", JSON.stringify(records)]])),
    ),
    write_zip(new Map([["nested/items.json", "[]"]])),
    write_zip(new Map([["items.json", new Uint8Array([0xff])]])),
  ];
  for (const content of invalid_zips)
    await expect(format.read_from_stream(content, "bad.generic")).rejects.toMatchObject({
      code: "file.invalid_structure",
    });
});
