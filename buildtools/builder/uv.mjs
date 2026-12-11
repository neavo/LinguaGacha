import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipBuffer } from "node:zlib";
import { extract } from "tar";
import { ensure_cached_archive } from "./archive-cache.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "698daab0890891db80485b6f400c1952b322c651f0a2a0213ce933da91e6a368",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "6d070845aa31c6733cc1e6e1900ffbbbfbaad6069a5a52a6ce5f745f179c9c3b",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "491d65a789c851fd4c05d7bcd053086bcfd0c949f4bacf80dff267da2d2b16bc",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "7102a7a85acbd33cd847451ead0b1e955ce28029e17ddb6bcc2bbc35f8fa2595",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "9324c585d3f3def97fb20f5964bb30c10356243dc814c334e2b053e40ce3078f",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "6590eab7ee7abf178b34ac8213e3b9ecff61c79c04a4f84cc381481cd0269113",
  },
});

/** 开发和发行从同一份已校验的归档提取目标平台的可执行文件。 */
export async function deploy_uv({ root, binDirectory, platform, arch }) {
  const target = `${platform}-${arch}`;
  const pin = UV_TARGETS[target];
  if (!pin) throw new Error(`Unsupported uv target: ${target}`);
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const base =
    process.env.ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL ||
    `https://github.com/astral-sh/uv/releases/download/${manifest.bundledTools.uv}`;
  const filename = `${pin.archive}-${pin.name}`; // 文件名包含摘要，变更版本时自动隔离缓存
  const file = await ensure_cached_archive({
    filename,
    url: `${base}/${pin.name}`,
    checksum: pin.archive,
  });
  await mkdir(binDirectory, { recursive: true });
  if (platform === "win32") {
    await writeFile(
      path.join(binDirectory, "uv.exe"),
      new ZipBuffer(await readFile(file)).get("uv.exe").contentSync(),
    );
    return;
  }
  const archiveEntry = pin.name.replace(".tar.gz", "/uv");
  await extract(
    {
      file,
      cwd: binDirectory,
      strip: 1,
      strict: true, // tar v8 严格模式在目标条目缺失时直接抛错
    },
    [archiveEntry],
  );
}
