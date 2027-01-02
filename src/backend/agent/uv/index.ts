import path from "node:path";
import { default_native_fs as fs } from "../../../native/native-fs";
import { select_package_source } from "../package-source";
import { command_arguments, create_command_queue, run_command } from "../workspace/runtime/command";
import { acquire_workspace_resource } from "../workspace/runtime/request-channel";
import { DEFAULT_PYTHON_VERSION, UV_INDEXES, uv_configuration } from "./runtime";
import { find_missing_python_specs, is_venv_ready, venv_python_path } from "./dependencies";
import type { UvApi, UvPythonCaptureResult } from "./types";

const enqueue = create_command_queue(); // 初始化与命令共用队列，避免并发创建共享工程。
let legacy_runtime_checked = false; // 当前根脚本只检查一次老用户残留声明。
// PyPI 轻量探活地址，以 `pip` 简单索引页核对官方源与镜像可达性。
const UV_PROBE_URLS = Object.freeze({
  official: `${UV_INDEXES.official}/pip/`,
  mirror: `${UV_INDEXES.mirror}/pip/`,
});
// 显式来源策略，出现后不再追加默认索引，避免混合两种来源。
const INDEX_OPTIONS = ["--default-index", "--index", "--index-url", "-i", "--extra-index-url"];
const HELP_OPTIONS = new Set(["--help", "-h", "--version", "-V"]);
// 仅读取信息的只读子命令，执行时免写锁与默认索引注入。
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
  ...INDEX_OPTIONS,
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
// 只为明确不改变环境的调用补 `--no-sync`。其他选项保留 uv 自身的同步语义。
const RUN_LOCAL_OPTIONS = new Set([
  "--offline",
  "--module",
  "-m",
  "--quiet",
  "-q",
  "--verbose",
  "-v",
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

/** 直调 `.venv` Python 时补齐虚拟环境上下文，使子进程内调用的工具与 `uv run` 一致。 */
function venv_environment(pythonRoot: string, directory: string): NodeJS.ProcessEnv {
  const env = environment(pythonRoot, directory);
  const venv_dir = path.join(directory, ".venv");
  const venv_bin = path.dirname(venv_python_path(directory));
  const path_key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  return {
    ...env,
    VIRTUAL_ENV: venv_dir,
    [path_key]: env[path_key] ? `${venv_bin}${path.delimiter}${env[path_key]}` : venv_bin,
  };
}

/** 只处理 uv 自己的参数，`--` 与程序名之后的选项原样交给程序。 */
function prepare_command(
  argv: string[],
  directory: string,
  ready: boolean,
): { defaultIndex: boolean; writes: boolean } {
  const words: string[] = [];
  let run_index = -1;
  let no_sync = false;
  let default_index = true;
  let help = false;
  let local_run = true;
  let extra_dependencies = false;
  let skip_value = false; // 取值选项后的一个参数不参与命令和程序边界判断。
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (skip_value) {
      skip_value = false;
      continue;
    }
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      words.push(arg);
      if (words.length === 1 && arg === "run") run_index = i;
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
      INDEX_OPTIONS.includes(name) ||
      name === "--no-index" ||
      name === "--offline" ||
      arg.startsWith("-i")
    )
      default_index = false;
    if (HELP_OPTIONS.has(name)) help = true;
    if (name === "--no-sync") no_sync = true;
    else if (!RUN_LOCAL_OPTIONS.has(name)) local_run = false;
    // 临时依赖即使显式跳过工程同步也需要解析包，包括紧凑写法 `-wnumpy`。
    if (name.startsWith("-w") || name === "--with" || name.startsWith("--with-"))
      extra_dependencies = true;
    skip_value = VALUE_OPTIONS.has(name) && !arg.includes("=");
  }
  const [command = "", subcommand = ""] = words;
  const name =
    command === "pip" || command === "tool" || command === "python"
      ? `${command} ${subcommand}`
      : command;
  if (run_index >= 0 && local_run && !no_sync && ready && is_venv_ready(directory)) {
    argv.splice(run_index + 1, 0, "--no-sync");
    no_sync = true;
  }
  const writes =
    !help && !READ_ONLY_COMMANDS.has(name) && (command !== "run" || !no_sync || extra_dependencies);
  return { writes, defaultIndex: writes && default_index && PACKAGE_COMMANDS.has(name) };
}

/** uv 要求 `UV_PROJECT` 目录存在。种子只在目录缺失时写入，暂存后改名，中断不会留下无声明的工程。 */
async function initialize(directory: string): Promise<void> {
  const staging = `${directory}.prepare`;
  await fs.remove_async(staging, { recursive: true, force: true });
  await fs.write_file(
    path.join(staging, "pyproject.toml"),
    `[project]\nname = "lg-python"\nversion = "0.0.0"\nrequires-python = "==${DEFAULT_PYTHON_VERSION}.*"\ndependencies = []\n`,
  );
  await fs.rename_async(staging, directory, { overwrite: false });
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

/** 旧依赖只检查到首次确认干净为止；目录移除后重新初始化。 */
function project_ready(directory: string): boolean {
  if (!fs.exists(directory)) {
    legacy_runtime_checked = false;
    return false;
  }
  if (!legacy_runtime_checked) legacy_runtime_checked = !has_legacy_runtime(directory);
  return legacy_runtime_checked;
}

/** 常规读取免锁。工程初始化、旧依赖清理和写命令共享同一队列和跨工程写锁。 */
async function run_uv(args: readonly string[]): Promise<void> {
  const argv = command_arguments(args, "uv");
  const { pythonRoot, uvExecutable } = uv_configuration();
  const directory = path.join(pythonRoot, "project");
  const env = environment(pythonRoot, directory);
  const execute = (command: readonly string[]) =>
    run_command("uv", uvExecutable, ["--no-config", ...command], { cwd: process.cwd(), env });
  const ready = project_ready(directory);
  const { writes, defaultIndex } = prepare_command(argv, directory, ready);

  if (writes || !ready) {
    await enqueue(async () => {
      const release = await acquire_workspace_resource("uv");
      try {
        // 排队期间其他脚本可能已完成初始化或清理，持锁后再核对。
        if (!project_ready(directory)) {
          if (!fs.exists(directory)) await initialize(directory);
          else await execute(["remove", "--frozen", "lg-runtime"]);
          legacy_runtime_checked = true;
        }
        if (defaultIndex)
          env["UV_DEFAULT_INDEX"] = UV_INDEXES[await select_package_source(UV_PROBE_URLS, "HEAD")];
        if (writes) await execute(argv);
      } finally {
        await release();
      }
    });
  }
  if (!writes) await execute(argv);
}

/** 直调 `.venv` Python 运行内联代码或脚本参数；仅在虚拟环境尚未创建时自动初始化一次。 */
async function run_python(
  input: string | readonly string[],
  options?: Readonly<{ capture?: boolean }>,
): Promise<void | UvPythonCaptureResult> {
  const argv = command_arguments(typeof input === "string" ? ["-c", input] : input, "uv.python");
  const { pythonRoot } = uv_configuration();
  const directory = path.join(pythonRoot, "project");
  const python = venv_python_path(directory);
  if (!is_venv_ready(directory)) await run_uv(["sync", "--no-install-project"]);
  return run_command("python", python, argv, {
    cwd: process.cwd(),
    env: venv_environment(pythonRoot, directory),
    capture: options?.capture === true,
  });
}

/** `@lg/uv` 的公开入口，只在完成绑定的根进程中可用。 */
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
  run: run_uv, // 执行 uv 命令，写操作排队持锁，常规只读 run 免锁并发。
  python: run_python as UvApi["python"], // 直调共享 `.venv` Python，免写锁且支持输出捕获。
});
