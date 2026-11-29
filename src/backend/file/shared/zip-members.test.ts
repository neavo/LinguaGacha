import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { expect, it } from "vitest";
import { read_zip_members } from "./zip-members";

it("清单包含全部成员及原始字节，不要求成员可解析或有翻译条目", () => {
  const bytes = new Uint8Array([0, 128, 255, 254, 65, 0]);
  const archive = Buffer.concat([
    ...createZipArchiveSync([
      ZipEntry.createSync("data/Broken.json", Buffer.from("{")),
      ZipEntry.createSync("data/Empty.json", Buffer.from("[]")),
      ZipEntry.createSync("binary", bytes),
    ]),
  ]);
  const files = read_zip_members(archive, "game.zip");
  expect([...files.keys()]).toEqual(["data/Broken.json", "data/Empty.json", "binary"]);
  expect(files.get("binary")!.contentSync().equals(bytes)).toBe(true);
});

it.each([
  ["data", "data/Actors.json"],
  ["Data", "data/empty/"],
  ["data/Actors.json", "data/actors.json"],
  ["data/Actors.json", "data/Actors.json/"],
  ["../escape.json", "good.json"],
  ["data/../escape.json", "good.json"],
  ["/absolute.json", "good.json"],
  ["C:/absolute.json", "good.json"],
  ["data/Actors.json.", "good.json"],
])("拒绝非法成员集合 %j", (...names) => {
  const entries = names.map((name) =>
    ZipEntry.createSync(name, name.endsWith("/") ? new Uint8Array() : Buffer.from("{}")),
  );
  const archive = Buffer.concat([...createZipArchiveSync(entries)]);
  expect(() => read_zip_members(archive, "game.zip")).toThrow(
    expect.objectContaining({ code: "file.invalid_structure" }),
  );
});

it("ZIP 同名记录使用最后一个载荷", () => {
  const bytes = Buffer.concat([
    ...createZipArchiveSync([
      ZipEntry.createSync("a.txt", Buffer.from("first")),
      ZipEntry.createSync("b.txt", Buffer.from("second")),
    ]),
  ]);
  for (
    let offset = bytes.indexOf("b.txt");
    offset >= 0;
    offset = bytes.indexOf("b.txt", offset + 1)
  )
    bytes.write("a.txt", offset); // 同时修改本地文件头和中央目录，不改变记录长度。
  const members = read_zip_members(bytes, "book.epub");
  expect([...members.keys()]).toEqual(["a.txt"]);
  expect(members.get("a.txt")!.contentSync().toString("utf8")).toBe("second");
});

it("拒绝符号链接成员", () => {
  const archive = Buffer.concat([
    ...createZipArchiveSync([ZipEntry.createSymlink("link.txt", "target.txt")]),
  ]);
  expect(() => read_zip_members(archive, "game.zip")).toThrow(
    expect.objectContaining({ code: "file.invalid_structure" }),
  );
});
