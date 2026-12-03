import { createHash, randomUUID } from "node:crypto";
import { writeFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ZipBuffer } from "node:zlib";
import { run_command } from "../process-exec.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "d905e1a64548255c3ed1235fc933e5f7d0d5b7351d2b458c715d47577fe1412c",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "ed4e96c5b2c69dc1d3f0866ad5e3b659eeb6bd3e0f2dcf60b7c7d8fa39e77e72",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "33566e9a9736a658745e843cae59e9d749c46b370ec1a96394a1bbae4cfc64bc",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "7c824762c7e6b38f30b3284876b58aa891373e67b759f9b70e0dfc2b4d2e2765",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "12c4aa5774d2924cbc8b9b7a6b351951f9dfc5d7f11995742ed558434114bd1d",
  },
});

/** 缓存保存官方归档。并发下载各写临时文件，只有摘要匹配的完整归档才进入缓存。 */
async function read_archive(file, url, digest) {
  try {
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") === digest) return bytes;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`uv download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error(`uv archive checksum mismatch: ${url}`);
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return bytes;
}

/** 开发和发行从同一份已校验的归档提取目标平台的可执行文件。 */
export async function deploy_uv({ root, binDirectory, platform, arch }) {
  const target = `${platform}-${arch}`;
  const pin = UV_TARGETS[target];
  if (!pin) throw new Error(`Unsupported uv target: ${target}`);
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const base =
    process.env.ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL ||
    `https://github.com/astral-sh/uv/releases/download/${manifest.bundledTools.uv}`;
  const cache = path.join(
    process.env.ELECTRON_BUILDER_CACHE || path.join(os.homedir(), ".cache"),
    "linguagacha-uv",
  );
  const filename = `${pin.archive}-${pin.name}`;
  await mkdir(cache, { recursive: true });
  const bytes = await read_archive(path.join(cache, filename), `${base}/${pin.name}`, pin.archive);
  await mkdir(binDirectory, { recursive: true });
  if (platform === "win32") {
    await writeFile(
      path.join(binDirectory, "uv.exe"),
      new ZipBuffer(bytes).get("uv.exe").contentSync(),
    );
    return;
  }
  // 归档参数相对于缓存目录，避免 GNU tar 把 Windows 盘符解析成远程主机。
  await run_command(
    "tar",
    [
      "-xzf",
      filename,
      "-C",
      path.resolve(binDirectory),
      "--strip-components=1",
      pin.name.replace(".tar.gz", "/uv"),
    ],
    { cwd: cache },
  );
}
