import { expect, it } from "vitest";
import { LRCFormat } from "./lrc-format";

const format = new LRCFormat();

it("逐字降级、多时间标签、同时间戳独立、空译文与零条目原样输出", async () => {
  const styled =
    "[ti:Title]\r\n[offset:-100]\r\n[00:12.30][00:45.60]<00:12.30>Hello <00:12.80>world[00:13.00]\r\n[00:50]\r\n# tail";
  const items = await format.read_from_stream(Buffer.from(styled), "sub.lrc");
  expect(items.map((item) => item.src)).toEqual(["Hello world"]);
  items[0]!.status = "PROCESSED";
  items[0]!.dst = "你好\n世界";
  const out = format.render_text(styled, items, "sub.lrc");
  expect(out.translated).toBe(
    "[ti:Title]\r\n[offset:-100]\r\n[00:12.30][00:45.60]你好\r\n[00:12.30][00:45.60]世界\r\n[00:50]\r\n# tail",
  );
  expect(out.bilingual).toContain("[00:12.30][00:45.60]Hello world\r\n[00:12.30][00:45.60]你好");

  const dup = "[00:01]one\n[00:01]two\n[00:02]three";
  const d_items = await format.read_from_stream(Buffer.from(dup), "sub.lrc");
  expect(d_items.map((item) => item.row)).toEqual([0, 1, 2]);
  d_items[0]!.status = "PROCESSED";
  d_items[0]!.dst = "";
  d_items[1]!.status = "PROCESSED";
  d_items[1]!.dst = "二\\n行";
  d_items[2]!.status = "NONE";
  d_items[2]!.dst = "暂存";
  const d_out = format.render_text(dup, d_items, "sub.lrc");
  expect(d_out.translated).toBe("[00:01]\n[00:01]二\\n行\n[00:02]three");
  expect(d_out.bilingual).toContain("[00:01]one\n[00:01]two\n[00:01]二\\n行");

  const empty = "[offset:50]\n[00:01]\n# end";
  expect(await format.read_from_stream(Buffer.from(empty), "empty.lrc")).toEqual([]);
  expect(format.render_text(empty, [], "empty.lrc")).toEqual({
    translated: empty,
    bilingual: empty,
  });
});

it("保留普通括号与未知元数据，拒绝越界时间与译文内时间标签", async () => {
  const text = "[unknown:value]\n[1:02.3]a <05> [name] (text)";
  const items = await format.read_from_stream(Buffer.from(text), "sub.lrc");
  expect(items[0]?.src).toBe("a <05> [name] (text)");
  expect(format.render_text(text, items, "sub.lrc").translated).toBe(text);
  items[0]!.status = "PROCESSED";
  items[0]!.dst = "bad [00:03] text";
  expect(() => format.render_text(text, items, "sub.lrc")).toThrow("sub.lrc:2:");
  await expect(
    format.read_from_stream(Buffer.from("[00:60]text"), "bad.lrc"),
  ).rejects.toMatchObject({
    public_details: { file: "bad.lrc", line: 1 },
  });
});
