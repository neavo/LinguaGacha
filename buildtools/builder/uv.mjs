import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipBuffer } from "node:zlib";
import { extract } from "tar";
import { ensure_cached_archive } from "./archive-cache.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "12d7e5283a4107716389940d8b7b9eff3e5e8152edf3cf51b26d3a7b6736b4ab",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "eb37547e938896bcaa35fb0d7e52b41cb5f62cf4e41f5ea5cc676216e8ef25ff",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "2eefc2d3869caf3d37b709ac7c06b5edf41fedae286a0c0d98f62ee20f8980b4",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "7f95115162af9e345304e9b4e3c7a24e0d0e1601220103b4fbffb7c1dd6adfe9",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "36f0b1614657755db8782842a627bc56f293a6275cfc5d14fa2d62b215646a55",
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
