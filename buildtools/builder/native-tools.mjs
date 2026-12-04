import { run_command } from "../process-exec.mjs";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Arch } from "electron-builder";
import { ensure_cached_archive } from "./archive-cache.mjs";
import { deploy_uv } from "./uv.mjs";

const GO_ARCH = { x64: "amd64", arm64: "arm64" }; // Node 架构名到 Go GOARCH 映射
const GO_OS = { win32: "windows", darwin: "darwin", linux: "linux" }; // Node 平台名到 Go GOOS 映射

// 发行包按目标平台与架构部署唯一的 oxc-parser 原生绑定，避免跨架构构建混入宿主绑定。
const OXC_BINDING_PACKAGES = Object.freeze({
  "win32-x64": "@oxc-parser/binding-win32-x64-msvc",
  "win32-arm64": "@oxc-parser/binding-win32-arm64-msvc",
  "darwin-x64": "@oxc-parser/binding-darwin-x64",
  "darwin-arm64": "@oxc-parser/binding-darwin-arm64",
  "linux-x64": "@oxc-parser/binding-linux-x64-gnu",
  "linux-arm64": "@oxc-parser/binding-linux-arm64-gnu",
});

/** 发行架构来自 electron-builder 的 Arch 枚举。 */
export function resolve_builder_arch(arch) {
  const name = Arch[arch];
  if (!GO_ARCH[name]) throw new Error(`Unsupported release architecture: ${String(name ?? arch)}.`);
  return name;
}

/** afterPack 只负责目标平台产物，共享 npm 与架构无关解析器在资源生成阶段完成。 */
export async function deploy_packaged_tools({
  root,
  appDirectory,
  resourcesDirectory,
  platform,
  arch,
}) {
  if (platform === "win32") {
    for (const name of ["cli", "berserker"]) {
      await build_native_tool({
        root,
        name,
        platform,
        arch,
        binary: path.join(appDirectory, `${name}.exe`),
      });
    }
  }
  await deploy_bundled_tools({ root, resourcesDirectory, platform, arch });
}

/** 开发与测试补齐宿主资产，发行调用方显式提供目标平台与架构。 */
export async function deploy_bundled_tools({ root, resourcesDirectory, platform, arch }) {
  const binDirectory = path.join(resourcesDirectory, "bin");
  await build_native_tool({
    root,
    name: "supervisor",
    platform,
    arch,
    binary: path.join(binDirectory, platform === "win32" ? "supervisor.exe" : "supervisor"),
  });
  await deploy_uv({ root, binDirectory, platform, arch });
  if (platform === "win32") {
    await build_native_tool({
      root,
      name: "node",
      platform,
      arch,
      binary: path.join(binDirectory, "node.exe"),
    });
    for (const name of ["npm", "npx"])
      await writeFile(
        path.join(binDirectory, `${name}.cmd`),
        `@ECHO OFF\r\nSETLOCAL\r\nSET ELECTRON_RUN_AS_NODE=1\r\n"%LG_NODE_EXECUTABLE%" "%LG_NPM_CLI_ROOT%\\${name}-cli.js" %*\r\nEXIT /B %ERRORLEVEL%\r\n`,
      );
  } else {
    await writeFile(
      path.join(binDirectory, "node"),
      '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "$LG_NODE_EXECUTABLE" "$@"\n',
      { mode: 0o755 },
    );
    for (const name of ["npm", "npx"])
      await writeFile(
        path.join(binDirectory, name),
        `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "$LG_NODE_EXECUTABLE" "$LG_NPM_CLI_ROOT/${name}-cli.js" "$@"\n`,
        { mode: 0o755 },
      );
  }
  await deploy_oxc_parser_binding({
    root,
    parsersDirectory: path.join(resourcesDirectory, "backend-parsers"),
    platform,
    arch,
  });
}

/** 直接构建到调用方的部署目录，避免开发与发行共用可写中转产物。 */
async function build_native_tool({ root, name, platform, arch, binary }) {
  if (!GO_OS[platform] || !GO_ARCH[arch])
    throw new Error(`Unsupported native target: ${platform}-${arch}`);
  const cwd = path.join(root, "buildtools/builder", name);
  await mkdir(path.dirname(binary), { recursive: true });
  try {
    // 测试固定使用宿主平台与架构，交叉构建只影响最终可执行文件。
    await run_command("go", ["test", "./..."], {
      cwd,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: GO_OS[process.platform],
        GOARCH: GO_ARCH[process.arch],
      },
      stdio: "inherit",
    });
    await run_command(
      "go",
      [
        "build",
        "-trimpath",
        "-ldflags",
        name === "berserker" ? "-s -w -H windowsgui" : "-s -w",
        "-o",
        binary,
        ".",
      ],
      {
        cwd,
        env: { ...process.env, CGO_ENABLED: "0", GOOS: GO_OS[platform], GOARCH: GO_ARCH[arch] },
        stdio: "inherit",
      },
    );
  } catch (cause) {
    if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
      throw new Error("Building native tools requires Go on PATH.", { cause });
    throw cause;
  }
  let info;
  try {
    info = await stat(binary);
  } catch (cause) {
    throw new Error(`Cannot read native tool: ${binary}`, { cause });
  }
  if (!info.isFile()) throw new Error(`Native tool is not a file: ${binary}`);
}

/** 按目标平台与架构部署 oxc-parser 原生绑定：同架构直拷本地依赖，跨架构按锁文件摘要下载。 */
async function deploy_oxc_parser_binding({ root, parsersDirectory, platform, arch }) {
  const target = `${platform}-${arch}`;
  const packageName = OXC_BINDING_PACKAGES[target];
  if (!packageName) throw new Error(`Unsupported oxc-parser target: ${target}`);
  const targetDirectory = path.join(parsersDirectory, "node_modules", packageName);
  if (platform === process.platform && arch === process.arch) {
    const source = path.join(root, "node_modules", packageName);
    await cp(source, targetDirectory, {
      recursive: true,
      filter: (entry) => path.basename(entry).toLowerCase() !== "readme.md",
    });
    return;
  }
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  const lockKey = `node_modules/${packageName}`;
  const entry = lock.packages?.[lockKey];
  if (!entry) throw new Error(`Missing lockfile entry for ${lockKey}`);
  const filename = `${packageName.replace(/^@/u, "").replace("/", "-")}-${entry.version}.tgz`;
  const { cacheDirectory } = await ensure_cached_archive({
    filename,
    url: entry.resolved,
    checksum: entry.integrity,
  });
  await mkdir(targetDirectory, { recursive: true });
  // 归档参数相对于缓存目录，避免 GNU tar 把 Windows 盘符解析成远程主机。
  await run_command(
    "tar",
    ["-xzf", filename, "-C", path.resolve(targetDirectory), "--strip-components=1"],
    { cwd: cacheDirectory },
  );
  await rm(path.join(targetDirectory, "README.md"), { force: true }); // 剔除包内说明文档，与同架构复制一致
}
