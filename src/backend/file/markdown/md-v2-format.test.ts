import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { create_item } from "../../../domain/item";
import { MDV2Format } from "./md-v2-format";

describe("MDV2Format", () => {
  it("read_text 与 stream 产出一致契约、布局 metadata 与规则跳过状态", async () => {
    const format = new MDV2Format();
    const data_uri = "data:image/png;base64,AAAA";
    const source = `# 标题\n\n![封面](${data_uri})\n正文第二行\n\n\`\`\`ts\ncode\n\`\`\`\n`;
    const items = await format.read_from_stream(new TextEncoder().encode(source), "docs/readme.md");
    expect(format.read_text(source, "docs/readme.md")).toEqual(items);
    expect(items).toEqual([
      expect.objectContaining({
        src: "# 标题",
        row: 0,
        file_type: "MD_V2",
        file_path: "docs/readme.md",
        status: "NONE",
        extra_field: { markdown: { before: "", after: "" } },
      }),
      expect.objectContaining({
        src: `![封面](${data_uri})\n正文第二行`,
        row: 2,
        status: "NONE",
        extra_field: { markdown: { before: "\n\n", after: "" } },
      }),
      expect.objectContaining({
        src: "```ts\ncode\n```",
        row: 5,
        status: "RULE_SKIPPED",
        extra_field: { markdown: { before: "\n\n", after: "\n" } },
      }),
    ]);
  });

  it("writer 按 row/id 排序只写单语，容忍非法 metadata 且 write_text 不依赖 file_type", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-md-v2-"));
    const format = new MDV2Format();
    const items = await format.read_from_stream(
      new TextEncoder().encode("# 标题\n\n![封面](data:image/png;base64,AAAA)\n"),
      "docs/demo.md",
    );
    items[0]!.id = 2;
    items[0]!.dst = "# 译题";
    items[0]!.status = "PROCESSED";
    items[1]!.id = 1;
    items[1]!.dst = "![译图](data:image/png;base64,AAAA)";
    items[1]!.status = "PROCESSED";

    await format.write_to_path([...items].reverse(), {
      translated_path: path.join(temp.path, "translated"),
      bilingual_path: path.join(temp.path, "bilingual"),
    });
    expect(fs.readFileSync(path.join(temp.path, "translated", "docs", "demo.md"), "utf-8")).toBe(
      "# 译题\n\n![译图](data:image/png;base64,AAAA)\n",
    );
    expect(fs.existsSync(path.join(temp.path, "bilingual", "docs", "demo.md"))).toBe(false);

    const bad_meta = create_item({
      status: "PROCESSED",
      src: "原文",
      dst: "译文",
      row: 0,
      file_type: "MD_V2",
      file_path: "demo.md",
      extra_field: { markdown: { before: 1, after: null } },
    });
    await format.write_to_path([bad_meta], {
      translated_path: temp.path,
      bilingual_path: path.join(temp.path, "bilingual"),
    });
    expect(fs.readFileSync(path.join(temp.path, "demo.md"), "utf-8")).toBe("译文");

    expect(
      format.write_text([
        create_item({
          status: "PROCESSED",
          id: 2,
          src: "[原文](https://example.com)",
          dst: "[译文](https://example.com)",
          row: 0,
          file_type: "NONE",
          file_path: "demo.md",
          extra_field: { markdown: { before: "", after: "\n" } },
        }),
      ]),
    ).toBe("[译文](https://example.com)\n");
  });
});
