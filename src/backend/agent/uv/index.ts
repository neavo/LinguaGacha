import path from "node:path";
import { default_native_fs as fs } from "../../../native/native-fs";
import { request_package_source } from "../package-source";
import { command_arguments, create_command_queue, run_command } from "../workspace/runtime/command";
import { acquire_workspace_resource } from "../workspace/runtime/request-channel";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES, uv_configuration } from "./runtime";
import { find_missing_python_specs } from "./dependencies";
import type { UvApi } from "./types";

const enqueue = create_command_queue(); // 初始化与命令共用队列，避免并发创建共享工程。
let legacy_runtime_checked = false; // 当前根脚本只检查一次老用户残留声明。
// 显式来源策略，出现后不再追加默认索引，避免混合两种来源。
const INDEX_OPTIONS = new Set([
  "--default-index",
  "--index",
  "--index-url",
  "-i",
  "--extra-index-url",
  "--no-index",
]);
const LOCAL_OPTIONS = new Set(["--offline", "--help", "-h", "--version", "-V"]); // 不访问包索引的调用
const HELP_OPTIONS = new Set(["--help", "-h", "--version", "-V"]);
const READ_ONLY_COMMANDS = new Set([
  "help",
  "pip list",
  "pip show",
  "pip freeze",
  "pip check",
  "tool list",
  "python list",
  "python find",
]);
// 只记录取值选项以跳过其值，参数合法性仍由 uv 校验。随附 uv 升级时核对 run/tool run --help。
const VALUE_OPTIONS = new Set([
  "--extra",
  "--no-extra",
  "--group",
  "--no-group",
  "--only-group",
  "--no-editable-package",
  "--env-file",
  "--with",
  "-w",
  "--with-editable",
  "--with-requirements",
  "--package",
  "--python-platform",
  "--from",
  "--constraints",
  "-c",
  "--build-constraints",
  "-b",
  "--overrides",
  "--torch-backend",
  "--find-links",
  "-f",
  "--index-strategy",
  "--keyring-provider",
  "--upgrade-package",
  "-P",
  "--upgrade-group",
  "--resolution",
  "--prerelease",
  "--prerelease-package",
  "--fork-strategy",
  "--exclude-newer",
  "--exclude-newer-package",
  "--no-sources-package",
  "--reinstall-package",
  "--link-mode",
  "--config-setting",
  "-C",
  "--config-settings-package",
  "--no-build-isolation-package",
  "--no-build-package",
  "--no-binary-package",
  "--cache-dir",
  "--refresh-package",
  "--python",
  "-p",
  "--color",
  "--allow-insecure-host",
  "--directory",
  "--project",
  "--config-file",
]);
// 会解析、锁定或安装包的命令，`run` 另需同步环境。
const PACKAGE_COMMANDS = new Set([
  "add",
  "remove",
  "sync",
  "lock",
  "run",
  "pip install",
  "pip sync",
  "pip compile",
  "tool install",
  "tool upgrade",
  "tool run",
]);

/** 隔离宿主的 uv 与 Python 配置，工程、解释器、缓存和工具限定在应用数据根，保留应用代理。 */
function environment(pythonRoot: string, directory: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:UV_|PYTHON|PIP_|CONDA_|VIRTUAL_ENV$)/iu.test(key)) delete env[key];
  }
  return {
    ...env,
    UV_PROJECT: directory,
    UV_PYTHON_INSTALL_DIR: path.join(pythonRoot, "interpreters"),
    UV_CACHE_DIR: path.join(pythonRoot, "cache"),
    UV_TOOL_DIR: path.join(pythonRoot, "tools"),
    UV_TOOL_BIN_DIR: path.join(pythonRoot, "bin"),
    UV_PYTHON_BIN_DIR: path.join(pythonRoot, "bin"),
    UV_PYTHON_INSTALL_BIN: "0",
    UV_PYTHON_INSTALL_REGISTRY: "0", // 不写入 Windows 注册表
    UV_MANAGED_PYTHON: "1",
    UV_NO_PROGRESS: "1",
    PYTHONUTF8: "1",
    PYTHONUNBUFFERED: "1", // 输出写文件时不攒块，界面才能实时观察
    PYTHONNOUSERSITE: "1",
  };
}

/**
 * 只看 uv 自己的参数，`--` 与 `run`／`tool run` 的程序名之后属于被执行程序。
 */
function inspect_command(argv: readonly string[]): { defaultIndex: boolean; writes: boolean } {
  const words: string[] = [];
  let sync = true;
  let default_index = true;
  let help = false;
  let extra_dependencies = false;
  let skip_value = false; // 取值选项后的一个参数不参与命令和程序边界判断。
  for (const arg of argv) {
    if (skip_value) {
      skip_value = false;
      continue;
    }
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      words.push(arg);
      const [first, second] = words;
      if (
        first === "run"
          ? words.length === 2
          : first === "tool" && second === "run" && words.length === 3
      )
        break;
      continue;
    }
    const name = arg.split("=", 1)[0]!;
    if (
      INDEX_OPTIONS.has(name) ||
      LOCAL_OPTIONS.has(name) ||
      (arg.startsWith("-i") && !arg.startsWith("--"))
    )
      default_index = false;
    if (HELP_OPTIONS.has(name)) help = true;
    if (
      name === "--with" ||
      name === "-w" ||
      name === "--with-editable" ||
      name === "--with-requirements"
    )
      extra_dependencies = true;
    if (name === "--no-sync") sync = false;
    skip_value = VALUE_OPTIONS.has(name) && !arg.includes("=");
  }
  const [command = "", subcommand = ""] = words;
  const name =
    command === "pip" || command === "tool" || command === "python"
      ? `${command} ${subcommand}`
      : command;
  return {
    defaultIndex: default_index && PACKAGE_COMMANDS.has(name) && (command !== "run" || sync),
    writes:
      !help && !READ_ONLY_COMMANDS.has(name) && (command !== "run" || sync || extra_dependencies),
  };
}

/** uv 要求 `UV_PROJECT` 目录存在。种子只在目录缺失时写入，暂存后改名，中断不会留下无声明的工程。 */
async function initialize(directory: string): Promise<void> {
  if (fs.exists(directory)) return;
  const staging = `${directory}.prepare`;
  await fs.remove_async(staging, { recursive: true, force: true });
  await fs.write_file(
    path.join(staging, "pyproject.toml"),
    `[project]\nname = "lg-python"\nversion = "0.0.0"\nrequires-python = "==${DEFAULT_PYTHON_VERSION}.*"\ndependencies = []\n`,
  );
  fs.rename(staging, directory);
}

/** 旧版曾向 dependencies 写入 `"lg-runtime"`；忽略注释与仅剩 source 的手工修改残留。 */
function has_legacy_runtime(directory: string): boolean {
  const manifest = path.join(directory, "pyproject.toml");
  if (!fs.exists(manifest)) return false;
  return fs
    .read_text_file(manifest)
    .split(/\r?\n/u)
    .some((line) => /["']lg-runtime(?:[\s[=<>!~;,"']|$)/u.test(line.replace(/#.*$/u, "")));
}

/** 在写锁内二次核对后交给 uv 保格式摘除旧 editable 声明。 */
async function remove_legacy_runtime(
  uvExecutable: string,
  directory: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (has_legacy_runtime(directory))
    await run_command("uv", uvExecutable, ["--no-config", "remove", "--frozen", "lg-runtime"], {
      cwd: process.cwd(),
      env,
    });
  legacy_runtime_checked = true;
}

/** `@lg/uv` 的公开入口，只在完成绑定的根进程中可用。依赖声明、虚拟环境与恢复均由 uv 负责。 */
export const uv: UvApi = Object.freeze({
  /** 查询路径不创建工程，调用者可先检查或修复声明。 */
  get directory() {
    return path.join(uv_configuration().pythonRoot, "project");
  },
  /** 只读检查共享工程 `.venv` 中的实际安装版本，返回缺失或版本不满足要求的 spec。 */
  missing(specs: readonly string[]): string[] {
    const items = command_arguments(specs, "uv.missing", { rejectBlank: true });
    return find_missing_python_specs(uv.directory, items);
  },
  /** 受理时固定参数与路径，初始化成功后再启动 uv。 */
  async run(args: readonly string[]): Promise<void> {
    const argv = command_arguments(args, "uv");
    const { pythonRoot, uvExecutable } = uv_configuration();
    const directory = uv.directory;
    await enqueue(async () => {
      const env = environment(pythonRoot, directory);
      const { defaultIndex, writes } = inspect_command(argv);
      const directory_exists = fs.exists(directory);
      if (!directory_exists) legacy_runtime_checked = false;
      const needs_cleanup =
        directory_exists && !legacy_runtime_checked && has_legacy_runtime(directory);
      if (directory_exists && !needs_cleanup) legacy_runtime_checked = true;
      let release =
        writes || !directory_exists || needs_cleanup
          ? await acquire_workspace_resource("uv")
          : undefined;
      try {
        if (!directory_exists) {
          await initialize(directory);
          legacy_runtime_checked = true;
        }
        if (needs_cleanup) await remove_legacy_runtime(uvExecutable, directory, env);
        if (!writes && release) {
          await release();
          release = undefined;
        }
        // 清理宿主配置之后注入，显式 CLI 索引参数仍优先于该环境变量。
        if (defaultIndex) env["UV_DEFAULT_INDEX"] = UV_INDEXES[await request_package_source()];
        // 程序以工作区为 cwd，相对路径与 Node 脚本一致。工程由 `UV_PROJECT` 定位。
        await run_command("uv", uvExecutable, ["--no-config", ...argv], {
          cwd: process.cwd(),
          env,
        });
      } finally {
        await release?.();
      }
    });
  },
});
