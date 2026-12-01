import { readdir, unlink } from "node:fs/promises";
import path from "node:path";

const LICENSE_NAME = /^(?:licen[cs]es?|copying|copyright|notice)(?:$|[-.])/iu;
const LICENSE_TEXT_EXTENSIONS = new Set([
  "",
  ".txt",
  ".md",
  ".markdown",
  ".html",
  ".htm",
  ".rst",
  ".apache",
  ".bsd",
]);

/** 在应用资源复制前清理 Electron 自带的许可文本，第三方资源随其所属包完整交付。 */
export default async function after_extract(context) {
  for (const entry of await readdir(context.appOutDir, { recursive: true, withFileTypes: true })) {
    if (
      entry.isFile() &&
      LICENSE_NAME.test(entry.name) &&
      LICENSE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    )
      await unlink(path.join(entry.parentPath, entry.name));
  }
}
