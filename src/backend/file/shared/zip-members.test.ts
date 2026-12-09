import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { expect, it } from "vitest";
import { read_zip_members } from "./zip-members";

it("保留全部成员原始字节，同名记录取最后载荷", () => {
  const bytes = new Uint8Array([0, 128, 255, 254, 65, 0]);
  const archive = Buffer.concat([
    ...createZipArchiveSync([
      ZipEntry.createSync("data/Broken.json", Buffer.from("{")),
      ZipEntry.createSync("binary", bytes),
    ]),
  ]);
  const files = read_zip_members(archive, "game.zip");
  expect([...files.keys()]).toEqual(["data/Broken.json", "binary"]);
  expect(files.get("binary")!.contentSync().equals(bytes)).toBe(true);

  const dup = Buffer.concat([
    ...createZipArchiveSync([
      ZipEntry.createSync("a.txt", Buffer.from("first")),
      ZipEntry.createSync("b.txt", Buffer.from("second")),
    ]),
  ]);
  for (let offset = dup.indexOf("b.txt"); offset >= 0; offset = dup.indexOf("b.txt", offset + 1)) {
    dup.write("a.txt", offset);
  }
  expect(read_zip_members(dup, "book.epub").get("a.txt")!.contentSync().toString("utf8")).toBe(
    "second",
  );
});

it("拒绝路径越界、大小写冲突、文件/目录冲突及符号链接成员", () => {
  const invalid_sets = [
    ["data", "data/Actors.json"],
    ["Data", "data/empty/"],
    ["data/Actors.json", "data/actors.json"],
    ["data/Actors.json", "data/Actors.json/"],
    ["../escape.json", "good.json"],
    ["data/../escape.json", "good.json"],
    ["/absolute.json", "good.json"],
    ["C:/absolute.json", "good.json"],
    ["data/Actors.json.", "good.json"],
  ];
  for (const names of invalid_sets) {
    const entries = names.map((name) =>
      ZipEntry.createSync(name, name.endsWith("/") ? new Uint8Array() : Buffer.from("{}")),
    );
    expect(() =>
      read_zip_members(Buffer.concat([...createZipArchiveSync(entries)]), "game.zip"),
    ).toThrow(expect.objectContaining({ code: "file.invalid_structure" }));
  }
  const symlink = Buffer.concat([
    ...createZipArchiveSync([ZipEntry.createSymlink("link.txt", "target.txt")]),
  ]);
  expect(() => read_zip_members(symlink, "game.zip")).toThrow(
    expect.objectContaining({ code: "file.invalid_structure" }),
  );
});
