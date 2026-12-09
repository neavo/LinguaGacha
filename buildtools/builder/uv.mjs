import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipBuffer } from "node:zlib";
import { extract } from "tar";
import { ensure_cached_archive } from "./archive-cache.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "3d03adbdd9f943190a6cc21042396d084f5389a2f2fdeea947616ed8f39d90f5",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "c01879cbb34ff21add63abe9a3ff44ce164eebf630b559b9a0fc3776604a86b9",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "b656d0fee47bfac6d2656743c74131b248aaadcfa7359fa0b0c05b07d8ed576a",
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
