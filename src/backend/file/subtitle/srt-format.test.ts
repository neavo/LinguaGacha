import { expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import { SRTFormat } from "./srt-format";

const format = new SRTFormat();

it("解析序号/时间轴/换行、空译文省略与双语去重及空文件保留", async () => {
  const text =
    "\n1\n00:00:01,000 --> 00:00:02,000\n第一句\n\nx\nwrong\n跳过\n\n2\n00:00:03,000 --> 00:00:04,000\n第二句\n第二行\n";
  const parsed = await format.read_from_stream(Buffer.from(text), "sub.srt");
  expect(parsed.map((item) => [item.row, item.src])).toEqual([
    [1, "第一句"],
    [2, "第二句\n第二行"],
  ]);
  expect(parsed[0]?.extra_field).toBe("00:00:01,000 --> 00:00:02,000");

  for (const dst of ["", " \n "]) {
    const items = [
      create_item({
        src: "删除",
        dst,
        status: "PROCESSED",
        row: 7,
        extra_field: "00:00:01,000 --> 00:00:02,000",
      }),
      create_item({
        src: "保留",
        dst: "暂存",
        status: "NONE",
        row: 9,
        extra_field: "00:00:03,000 --> 00:00:04,000",
      }),
    ];
    const output = format.render_text("", items, "sub.srt");
    expect(
      (await format.read_from_stream(Buffer.from(output.translated), "sub.srt")).map((i) => [
        i.row,
        i.src,
      ]),
    ).toEqual([[1, "保留"]]);
    expect(output.bilingual).toContain("7\n00:00:01,000 --> 00:00:02,000\n删除\n\n");
  }

  expect(
    format.render_text(
      "",
      [create_item({ src: "同文", dst: "同文", status: "PROCESSED", row: 1, extra_field: "time" })],
      "sub.srt",
    ).bilingual,
  ).toBe("1\ntime\n同文\n\n");
  expect(format.render_text("\n", [], "empty.srt")).toEqual({ translated: "\n", bilingual: "\n" });
});

it("正文空行分隔抛错，尾部换行作为块间分隔正常写回", async () => {
  const item = create_item({
    src: "源文",
    dst: "前\n\n后",
    status: "PROCESSED",
    row: 7,
    extra_field: "00:00:01,000 --> 00:00:02,000",
  });
  expect(() => format.render_text("", [item], "sub.srt")).toThrow(
    expect.objectContaining({
      code: "file.invalid_structure",
      public_details: { file: "sub.srt", subtitle: 7 },
    }),
  );
  item.dst = "完整\n\n";
  const output = format.render_text("", [item], "sub.srt");
  expect((await format.read_from_stream(Buffer.from(output.translated), "sub.srt"))[0]?.src).toBe(
    "完整",
  );
});
