import { createZipArchiveSync, ZipEntry } from "node:zlib";

export type ZipContents = Map<string, string | Uint8Array>;

/** EPUB 的 mimetype 首先写入且不压缩；所有资源沿用原路径与 STORE 写出方式。 */
export function write_zip(contents: ZipContents): Buffer {
  const entries: ZipEntry[] = [];
  const add = (name: string, value: string | Uint8Array): void => {
    entries.push(
      ZipEntry.createSync(name, typeof value === "string" ? Buffer.from(value) : value, {
        method: "store",
      }),
    );
  };
  const mimetype = contents.get("mimetype");
  if (mimetype !== undefined) add("mimetype", mimetype);
  for (const [name, value] of contents) if (name !== "mimetype") add(name, value);
  return Buffer.concat([...createZipArchiveSync(entries)]);
}
