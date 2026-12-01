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
    archive: "e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d",
  },
  "darwin-x64": {
    name: "uv-x86_64-apple-darwin.tar.gz",
    archive: "153e03197588204c04fc4c81cc4bafbfa4280222a385e4ee36a87aeec0ae63b4",
  },
  "linux-arm64": {
    name: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archive: "14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2",
  },
  "linux-x64": {
    name: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archive: "bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c",
  },
  "win32-arm64": {
    name: "uv-aarch64-pc-windows-msvc.zip",
    archive: "f223bcd3fa010174ffeeb885cc1d5334bb81388640c65baa5b8b42b47017337e",
  },
  "win32-x64": {
    name: "uv-x86_64-pc-windows-msvc.zip",
    archive: "297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683",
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
