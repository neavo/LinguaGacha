import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build, type PluginOption, type ResolveOptions } from "vite";

const exec_file = promisify(execFile); // 异步执行 Electron 子进程
const dev_electron = createRequire(import.meta.url)("electron") as string; // 开发版 Electron 可执行路径

/** 启动 Electron 测试子进程的公共执行选项。 */
export interface ElectronExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  timeout?: number;
}

/** Electron 测试子进程的标准输出与标准错误。 */
export interface ElectronExecResult {
  stdout: string;
  stderr: string;
}

/**
 * 解析用于 `ELECTRON_RUN_AS_NODE` 或工作区运行时的 Electron 可执行路径。
 * 打包应用直接进入产品入口，加载独立 Electron 主进程探针请直接使用 `run_electron_app`。
 */
export function resolve_test_electron_path(): string {
  return process.env.LINGUAGACHA_TEST_ELECTRON || dev_electron;
}

/**
 * 以真实 Electron 主进程运行测试探针。
 * 自动隔离独立 `userData`、清理 `ELECTRON_RUN_AS_NODE` 与 `NODE_OPTIONS`，并默认关闭 GPU 稳定并发启动。
 */
export async function run_electron_app(
  entry: string,
  args: string[] = [],
  options: ElectronExecOptions = {},
): Promise<ElectronExecResult> {
  const profile_dir = await mkdtemp(path.join(os.tmpdir(), "lg-electron-profile-"));
  const switches = [`--user-data-dir=${profile_dir}`, "--disable-gpu"];
  try {
    return await exec_file(dev_electron, [...switches, entry, ...args], {
      cwd: options.cwd,
      env: build_electron_env(options.env, false),
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      timeout: options.timeout ?? 25_000,
      windowsHide: true,
    });
  } finally {
    await rm(profile_dir, { recursive: true, force: true });
  }
}

/**
 * 以 `ELECTRON_RUN_AS_NODE=1` 在 Electron 内置 Node 中运行脚本。
 * 默认允许通过 `LINGUAGACHA_TEST_ELECTRON` 指向发行包验收。
 */
export async function run_electron_node(
  args: string[],
  options: ElectronExecOptions & { allowDeployed?: boolean } = {},
): Promise<ElectronExecResult> {
  const executable = options.allowDeployed === false ? dev_electron : resolve_test_electron_path();
  return exec_file(executable, args, {
    cwd: options.cwd,
    env: build_electron_env(options.env, true),
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    timeout: options.timeout ?? 25_000,
    windowsHide: true,
  });
}

/** 将被测 TypeScript 模块打包为 ESM 产物，供真实 Electron 探针直接导入。 */
export async function bundle_electron_modules(options: {
  entry: string | Record<string, string>;
  outDir: string;
  external?: Array<string | RegExp>;
  fileName?: string;
  plugins?: PluginOption[];
  publicDir?: false;
  resolve?: ResolveOptions;
}): Promise<void> {
  await build({
    configFile: false,
    logLevel: "silent",
    ...(options.publicDir !== undefined ? { publicDir: options.publicDir } : {}),
    ...(options.plugins !== undefined ? { plugins: options.plugins } : {}),
    ...(options.resolve !== undefined ? { resolve: options.resolve } : {}),
    build: {
      outDir: options.outDir,
      minify: false,
      lib: {
        entry: options.entry,
        formats: ["es"],
        fileName: (_format, name) =>
          typeof options.entry === "string" ? (options.fileName ?? `${name}.mjs`) : `${name}.mjs`,
      },
      rolldownOptions: {
        external: options.external ?? ["electron", /^node:/u],
        platform: "node",
        output: { chunkFileNames: "[name]-[hash].mjs" }, // 仓库外没有 package.json 声明共享分块的模块类型。
      },
    },
  });
}

/** 将自包含探针脚本打包为单文件 ESM，供仓库外 `ELECTRON_RUN_AS_NODE` 验收执行。 */
export async function bundle_electron_script(options: {
  entry: string;
  outDir: string;
  fileName?: string;
}): Promise<string> {
  const file_name = options.fileName ?? "smoke.mjs";
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      ssr: options.entry,
      target: "node26",
      outDir: options.outDir,
      rolldownOptions: { output: { entryFileNames: file_name, codeSplitting: false } },
    },
    ssr: { noExternal: true },
  });
  return path.join(options.outDir, file_name);
}

/** 构造子进程环境变量；显式传入 `undefined` 的键会从子进程环境中移除。 */
function build_electron_env(
  overrides: NodeJS.ProcessEnv | undefined,
  run_as_node: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "" };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  if (run_as_node) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
