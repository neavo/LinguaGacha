import { expect, it } from "vitest";

import { image_fixture } from "../test/image-fixture";
import { read_image_book, read_image_text_style } from "./image-package";

it("图片相对路径拒绝越界与大小写冲突", () => {
  const escaped = image_fixture(["p1"]);
  escaped.book.pages[0]!.relativePath = "../page.png";
  expect(() => read_image_book(escaped.book, escaped.records)).toThrow();

  const duplicated = image_fixture(["p1", "p2"]);
  duplicated.book.pages[0]!.relativePath = "chapter/Page.png";
  duplicated.book.pages[1]!.relativePath = "chapter/page.PNG";
  expect(() => read_image_book(duplicated.book, duplicated.records)).toThrow(
    "Invalid or duplicate image relative path",
  );
});

it("写字区域必须有原文，纯原图页可以没有条目", () => {
  const { book, records } = image_fixture(["p1"]);
  expect(() => read_image_book(book, [])).toThrow("requires non-empty source text");
  book.pages[0]!.regions = [];
  expect(() => read_image_book(book, records)).toThrow("Invalid image record reference");
  expect(read_image_book(book, []).pages).toHaveLength(1);
});

it("补丁必须声明独立掩码，图片包拒绝矢量原图", () => {
  const { book, records } = image_fixture(["page"]);
  const page = book.pages[0]!;
  const region = page.regions[0]!;
  const { path, box } = region.patch!;
  const legacy = { ...book, pages: [{ ...page, regions: [{ ...region, patch: { path, box } }] }] };
  expect(() => read_image_book(legacy, records)).toThrow("Invalid image state");
  region.patch!.mask = "patch-masks/another/text.png";
  expect(() => read_image_book(book, records)).toThrow("Invalid image patch member path");
  region.patch!.mask = "patch-masks/page/text.png";
  page.original = "originals/page.svg";
  expect(() => read_image_book(book, records)).toThrow("Invalid original path");
});

it.each(["box", "patch"] as const)("拒绝超出页面的 %s", (kind) => {
  const { book, records } = image_fixture(["page"]);
  const region = book.pages[0]!.regions[0]!;
  const box = kind === "box" ? region.box : region.patch!.box;
  box[0] = 1;
  expect(() => read_image_book(book, records)).toThrow("Image region bounds exceed page");
});

it("图片包保留原稿版式、字体、字重、字号与描边样式，拒绝越界和非法字符", () => {
  const { book, records } = image_fixture(["page"]);
  const region = book.pages[0]!.regions[0]!;
  const layout = {
    direction: "horizontal-tb",
    font: "Microsoft YaHei",
    fontWeight: 700,
    strokeWidth: 0,
    angle: -35.8,
    align: "start",
    lineHeight: 1.65,
    paragraphGap: 0.9,
    strokeColor: [24, 160, 88],
    sourceFontSize: 28,
  } as const;
  Object.assign(region, layout);
  expect(read_image_book(book, records).pages[0]!.regions[0]).toMatchObject(layout);
  region.angle = 180;
  expect(read_image_book(book, records).pages[0]!.regions[0]!.angle).toBe(180);
  for (const invalid of [
    { font: "   " },
    { font: "Arial;color:red" },
    { font: "Font\nName" },
    { fontWeight: 50 },
    { fontWeight: 950 },
    { fontWeight: 450.5 },
    { strokeWidth: -0.5 },
    { strokeWidth: 31 },
    { angle: -180 },
    { angle: 181 },
    { align: "left" },
    { lineHeight: 0.9 },
    { lineHeight: 2.6 },
    { paragraphGap: -0.1 },
    { paragraphGap: 2.1 },
    { strokeColor: [0, 0, 256] },
    { sourceFontSize: 3 },
  ]) {
    const page = { ...book.pages[0], regions: [{ ...region, ...invalid }] };
    expect(() => read_image_book({ ...book, pages: [page] }, records)).toThrow(
      "Invalid image state",
    );
  }
  expect(
    read_image_text_style({
      font: "KaiTi",
      fontWeight: 700,
      fontSize: 24,
      textColor: [10, 20, 30],
      strokeColor: null,
      strokeWidth: 2.5,
    }),
  ).toMatchObject({ font: "KaiTi", strokeColor: null, strokeWidth: 2.5 });
  expect(() => read_image_text_style({ unknown: true })).toThrow("Invalid image text style");
});
