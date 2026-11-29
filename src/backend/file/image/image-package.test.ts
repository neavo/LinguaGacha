import { ZipBuffer } from "node:zlib";
import { expect, it } from "vitest";

import { image_fixture } from "../../../test/image-fixture";
import { read_image_package } from "./image-package";

it("入库要求补丁掩码存在且没有额外文件", async () => {
  const archive = new ZipBuffer(await image_fixture(["page"]).pack());
  const mask = "patch-masks/page/text.png";
  const bytes = archive.get(mask).contentSync();
  const read = () => read_image_package(archive.toBufferSync(), "book.image");
  archive.delete(mask);
  expect(read).toThrow(mask);
  archive.addSync(mask, bytes);
  archive.addSync("extra.png", bytes);
  expect(read).toThrow("extra.png");
});

it("入库读取 AVIF 原图清单，像素解码由工作区负责", async () => {
  const fixture = image_fixture(["page"]);
  Object.assign(fixture.book.pages[0]!, {
    original: "originals/page.avif",
    relativePath: "page.avif",
  });
  expect(read_image_package(await fixture.pack(), "book.image")).toEqual({
    book: fixture.book,
    records: fixture.records,
  });
});
