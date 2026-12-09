import { expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import { ASSFormat } from "./ass-ssa-format";

const FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";
const PREFIX = "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,";
const format = new ASSFormat();

it("按边界写回正文/双语/分段/旧项目行号，保留原始布局与 Events 外内容", async () => {
  const prefix = "Dialogue: 0,0:00:01.00,0:00:02.00,{{CONTENT}},Hello,0,0,0,,";
  const text = `[Events]\r\n${FORMAT}\r\n${prefix}Hello\r\n; 尾部  \r\n`;
  const items = await format.read_from_stream(Buffer.from(text), "sub.ass");
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ src: "Hello", row: 2, file_type: "ASS" });
  items[0]!.status = "PROCESSED";
  items[0]!.dst = "你好,世界$&{{CONTENT}}\n第二行";
  const output = format.render_text(text, items, "sub.ass");
  expect(output.translated).toBe(
    `[Events]\r\n${FORMAT}\r\n${prefix}你好,世界$&{{CONTENT}}\\N第二行\r\n; 尾部  \r\n`,
  );
  expect(output.bilingual).toContain(`${prefix}Hello\\N你好,世界$&{{CONTENT}}\\N第二行`);

  // 段落切换重读字段，Events 外 Dialogue 保留
  const multi = `[Events]\n${FORMAT}\n${PREFIX}A\n[Other]\nDialogue: raw\n[Events]\nFormat: Layer, Text\nDialogue: 0,B,C`;
  expect((await format.read_from_stream(Buffer.from(multi), "sub.ass")).map((i) => i.src)).toEqual([
    "A",
    "B,C",
  ]);
  expect(format.render_text(multi, [], "sub.ass").translated).toBe(multi);

  // 旧项目行号与空译文/未完成写回，不受历史模板干扰
  const before = `[Events]\n${FORMAT}\n${PREFIX}首句\u2028尾句\n`;
  const legacy_src = `${before}${PREFIX}原文\n`;
  const item = create_item({
    row: 4,
    src: "原文",
    dst: "",
    status: "PROCESSED",
    extra_field: "错误{{CONTENT}}模板",
  });
  const structural = create_item({ row: 3, src: "", extra_field: "尾句" });
  expect(format.render_text(legacy_src, [structural, item], "old.ass")).toEqual({
    translated: `${before}${PREFIX}\n`,
    bilingual: legacy_src,
  });
  item.status = "NONE";
  item.dst = "暂存";
  expect(format.render_text(legacy_src, [structural, item], "old.ass").translated).toBe(legacy_src);
});

it("无 Format 时识别 ASS/SSA 默认布局，拒绝 Text 非末列与缺列行", async () => {
  for (const first of ["0", "Marked=0"]) {
    const text = `[Events]\n${PREFIX.replace("Dialogue: 0,", `Dialogue: ${first},`)}one,two\\Nthree`;
    expect((await format.read_from_stream(Buffer.from(text), "sub.ssa"))[0]?.src).toBe(
      "one,two\nthree",
    );
  }
  await expect(
    format.read_from_stream(
      Buffer.from("[Events]\nFormat: Text, Layer\nDialogue: hello,0"),
      "bad.ass",
    ),
  ).rejects.toMatchObject({
    code: "file.invalid_structure",
    public_details: { file: "bad.ass", line: 2 },
  });
  await expect(
    format.read_from_stream(Buffer.from("[Events]\nDialogue: too,few,fields"), "bad.ass"),
  ).rejects.toMatchObject({ code: "file.invalid_structure" });
});
