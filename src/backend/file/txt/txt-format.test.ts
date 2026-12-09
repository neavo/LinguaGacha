import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { create_item } from "../../../domain/item";
import { TXTFormat } from "./txt-format";

describe("TXTFormat", () => {
  it("按换行符读取 TXT 并写出单语/双语（含同文去重与完成空译文）", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-txt-format-"));
    const format = new TXTFormat();
    const parsed = await format.read_from_stream(
      new TextEncoder().encode("第一行\r\n第二行\n第三行"),
      "a.txt",
    );
    expect(parsed.map((item) => [item.row, item.src, item.file_type])).toEqual([
      [0, "第一行", "TXT"],
      [1, "第二行", "TXT"],
      [2, "第三行", "TXT"],
    ]);

    await format.write_to_path(
      [
        create_item({
          status: "PROCESSED",
          src: "同文",
          dst: "同文",
          row: 0,
          file_type: "TXT",
          file_path: "story/dialog.txt",
        }),
        create_item({
          status: "PROCESSED",
          src: "原文",
          dst: "译文",
          row: 1,
          file_type: "TXT",
          file_path: "story/dialog.txt",
        }),
        create_item({
          status: "PROCESSED",
          src: "清行",
          dst: "",
          row: 2,
          file_type: "TXT",
          file_path: "story/dialog.txt",
        }),
      ],
      {
        translated_path: path.join(temp.path, "translated"),
        bilingual_path: path.join(temp.path, "bilingual"),
      },
    );

    expect(fs.readFileSync(path.join(temp.path, "translated/story/dialog.txt"), "utf-8")).toBe(
      "同文\n译文\n",
    );
    expect(fs.readFileSync(path.join(temp.path, "bilingual/story/dialog.txt"), "utf-8")).toBe(
      "同文\n原文\n译文\n清行",
    );
  });
});
