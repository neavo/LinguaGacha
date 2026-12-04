import { run_command } from "../process-exec.mjs";
import { createHash } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const CACHE_FILE = ".development-cache";
// `go env` 的完整输出含临时目录，只取影响工具构建的稳定配置。
const GO_BUILD_ENV = ["GOVERSION", "GOFLAGS", "GOAMD64", "GOARM64", "GOEXPERIMENT", "GOWORK"];

/** 依赖安装、构建规则和 Go 工具共同决定静态资源，业务源码由 Vite 每次重建。 */
export async function read_development_inputs(root) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([process.version, process.platform, process.arch]));
  for (const file of [
    "buildtools/process-exec.mjs",
    "buildtools/builder/archive-cache.mjs",
    "buildtools/builder/native-tools.mjs",
    "buildtools/builder/uv.mjs",
    "package.json",
    "package-lock.json",
  ])
    hash.update(await readFile(path.join(root, file)));
  // 发行入口、CLI 和更新器不参与开发资源，变化时无需重建共享依赖与工具。
  for (const directory of [
    "buildtools/resources",
    "buildtools/builder/supervisor",
    ...(process.platform === "win32" ? ["buildtools/builder/node"] : []),
  ]) {
    const base = path.join(root, directory);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort();
    for (const file of files) {
      hash.update(path.relative(root, file));
      hash.update(await readFile(file));
    }
  }
  for (const name of ["supervisor", ...(process.platform === "win32" ? ["node"] : [])])
    hash.update(
      await run_command("go", ["env", "-json", ...GO_BUILD_ENV], {
        cwd: path.join(root, "buildtools/builder", name),
        env: { ...process.env, CGO_ENABLED: "0" },
      }),
    );
  return hash.digest("hex");
}

/** 只在准备完成后记录输入快照；调用方持有输出目录锁。 */
export async function prepare_development_resources({ output, inputs, prepare }) {
  const file = path.join(output, CACHE_FILE);
  const previous = await read_optional(file);
  if (previous === `${inputs}\n`) {
    console.info("Development resources unchanged; reusing dependencies and native tools.");
    return;
  }
  await rm(file, { force: true });
  await prepare();
  await writeFile(file, `${inputs}\n`);
}

/** 缓存记录可缺失，其它读取错误仍阻止构建。 */
async function read_optional(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined; // 首次构建没有缓存记录。
    throw error;
  }
}
