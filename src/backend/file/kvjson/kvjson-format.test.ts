import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { create_item } from "../../../domain/item";
import { KVJSONFormat } from "./kvjson-format";

describe("KVJSONFormat", () => {
  it("按键值关系识别状态、忽略非对象 JSON，写回保留基线与非条目字段且空译文不回退", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-kv-"));
    const format = new KVJSONFormat();

    expect(
      format
        .read_items({ "": "", 已翻: "已处理", 待翻: "待翻", 忽略: 1 }, "a.json")
        .map((i) => [i.src, i.dst, i.status]),
    ).toEqual([
      ["", "", "RULE_SKIPPED"],
      ["已翻", "已处理", "PROCESSED"],
      ["待翻", "待翻", "NONE"],
    ]);
    expect(format.read_items([{ message: "台词" }], "message.json")).toEqual([]);

    const original = Buffer.from(
      JSON.stringify({ a: "A", b: "", c: "旧译文", d: "旧译文", extra: 42 }),
    );
    const items = [
      create_item({ src: "a", dst: "B", status: "NONE", file_type: "KVJSON", file_path: "x.json" }),
      create_item({ src: "b", dst: "B", status: "NONE", file_type: "KVJSON", file_path: "x.json" }),
      create_item({
        src: "c",
        dst: "",
        status: "PROCESSED",
        file_type: "KVJSON",
        file_path: "x.json",
      }),
      create_item({
        src: "d",
        dst: "新译文",
        status: "PROCESSED",
        file_type: "KVJSON",
        file_path: "x.json",
      }),
    ];
    await format.write_to_path(
      items,
      { translated_path: dir.path, bilingual_path: dir.path },
      () => original,
    );
    expect(JSON.parse(fs.readFileSync(path.join(dir.path, "x.json"), "utf8"))).toEqual({
      a: "A",
      b: "b",
      c: "",
      d: "新译文",
      extra: 42,
    });
  });
});
