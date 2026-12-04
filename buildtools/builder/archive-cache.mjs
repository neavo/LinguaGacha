import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** 复用 electron-builder 缓存根并保存远程归档；仅下载时校验一次摘要并原子落盘，命中缓存不再重算哈希。 */
export async function ensure_cached_archive({ filename, url, checksum }) {
  const cacheDirectory = path.join(
    process.env.ELECTRON_BUILDER_CACHE || path.join(os.homedir(), ".cache"),
    "lg-build",
  );
  await mkdir(cacheDirectory, { recursive: true });
  const file = path.join(cacheDirectory, filename);
  try {
    if ((await stat(file)).isFile()) return { cacheDirectory, file }; // 已原子落盘的缓存视为已校验
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Archive download failed (${url}): HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const separator = checksum.indexOf("-"); // 含连字符按 SRI（如 sha512-base64），否则按 sha256 hex
  const algorithm = separator > 0 ? checksum.slice(0, separator) : "sha256";
  const digest = separator > 0 ? checksum.slice(separator + 1) : checksum;
  const encoding = separator > 0 ? "base64" : "hex";
  if (createHash(algorithm).update(bytes).digest(encoding) !== digest)
    throw new Error(`Archive checksum mismatch: ${url}`);
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return { cacheDirectory, file };
}
