import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipBuffer } from "node:zlib";
import { extract } from "tar";
import { ensure_cached_archive } from "./archive-cache.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "fd5de59c5e2bb987ee79ecfc4176973a0ad0befa8a8833e2dbf09a17678a6c21",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "75e3ab5a3697d6dcc63c1a164d22e1737b7f3d14f81ee0a139eae6727f95def5",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "9c7ffc5ef480251577f6388ef1c09b5d717a61df5b23bdbd03ebf63ee9102767",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "0bfe1e1319fcf977189b2cae1e39de6525f9412714a580b5c6d209d03e7dceab",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "3992b7145b046670430ef0b7797c6df30072f934c944cc3cd0ef67630eef2055",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "acd56d3aa1f34368c52f7f5d3230abdf3e17f43247c396c0096821f5219b5c6c",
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
