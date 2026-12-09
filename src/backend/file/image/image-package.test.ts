import { ZipBuffer } from "node:zlib";
import { expect, it } from "vitest";

import { image_fixture } from "../../../test/image-fixture";
import { read_image_package } from "./image-package";

it("入库校验补丁掩码与无额外文件，并支持读取 AVIF 原图清单", () => {
  const archive = new ZipBuffer(image_fixture(["page"]).pack());
  const mask = "patch-masks/page/text.png";
  const bytes = archive.get(mask).contentSync();
  const read = () => read_image_package(archive.toBufferSync(), "book.image");
  archive.delete(mask);
  expect(read).toThrow(mask);
  archive.addSync(mask, bytes);
  archive.addSync("extra.png", bytes);
  expect(read).toThrow("extra.png");

  const avif = image_fixture(["page"]);
  Object.assign(avif.book.pages[0]!, {
    original: "originals/page.avif",
    relativePath: "page.avif",
  });
  expect(read_image_package(avif.pack(), "book.image")).toEqual({
    book: avif.book,
    records: avif.records,
  });
});
