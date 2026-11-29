import assert from "node:assert/strict";
import { ZipBuffer } from "node:zlib";
import { write_zip, type ZipContents } from "../backend/file/epub/epub-zip";

export { write_zip };

/** 测试编辑夹具使用普通 Map，生产读取仍按需解压。 */
export function read_zip_fixture(bytes: Uint8Array): ZipContents {
  const archive = new ZipBuffer(bytes);
  const files: ZipContents = new Map();
  for (const entry of archive.values())
    if (entry.isFile) files.set(entry.name, entry.contentSync());
  return files;
}

/** 已修改成员可能是字符串，其余成员按 UTF-8 读取。 */
export function zip_text(files: ZipContents, path: string): string {
  const value = files.get(path);
  assert(value !== undefined, `ZIP member not found: ${path}`);
  return typeof value === "string" ? value : new TextDecoder().decode(value);
}
