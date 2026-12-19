import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZipBuffer } from "node:zlib";
import { extract } from "tar";
import { ensure_cached_archive } from "./archive-cache.mjs";

// 发行名使用 LLVM 目标名称，不能直接拼接 Node 的平台和架构。
const UV_TARGETS = Object.freeze({
  "darwin-arm64": {
    name: "uv-aarch64-apple-darwin.tar.gz",
    archive: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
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
