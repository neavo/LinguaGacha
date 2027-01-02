import { createRequire } from "node:module";
import path from "node:path";
import { select_package_source } from "../package-source";
import { command_arguments, create_command_queue, run_command } from "../workspace/runtime/command";
import { acquire_workspace_resource } from "../workspace/runtime/request-channel";
import { find_missing_npm_specs } from "./dependencies";
import { NPM_REGISTRIES, npm_configuration } from "./runtime";
import type { NpmApi } from "./types";

const enqueue = create_command_queue(); // 同进程内的 npm 调用串行执行，避免并发改写共享工程与交错日志。
// npm 轻量探活地址，用标准 ping 接口核对官方源与镜像可达性。
const NPM_PROBE_URLS = Object.freeze({
  official: `${NPM_REGISTRIES.official}-/ping`,
  mirror: `${NPM_REGISTRIES.mirror}-/ping`,
});
// 可能解析或下载包的命令，别名由随附 npm 自身展开。
const PACKAGE_COMMANDS = new Set(["install", "ci", "update", "search", "view", "exec"]);
// 不改写共享工程的只读命令，执行时免申请跨工程写锁。
const READ_ONLY_COMMANDS = new Set(["help", "list", "view", "search", "explain", "whoami"]);

/** 随附 npm 的配置加载器，未提供类型声明，只描述这里读取的部分。 */
type NpmConfig = {
  load(): Promise<void>;
  get(key: string): unknown;
  find(key: string): string | null; // 值所在的配置层，内建默认值为 `default`
  parsedArgv: { remain: string[] };
};
type NpmConfigModule = new (options: Record<string, unknown>) => NpmConfig;

/**
 * 用随附 npm 自身的参数解析与配置加载判断：本次调用会取包，且 `registry` 仍是内建默认值。
 * CLI、环境、项目、用户和全局配置的优先级与 `exec --` 边界因此与实际执行一致。
 */
async function inspect_command(
  npm_path: string,
  argv: readonly string[],
  cwd: string,
): Promise<{ defaultRegistry: boolean; writes: boolean }> {
  const load = createRequire(path.join(npm_path, "package.json"));
  const Config = load("@npmcli/config") as NpmConfigModule;
  const { deref } = load("./lib/utils/cmd-list.js") as {
    deref: (name: string | undefined) => string | undefined;
  };
  const { definitions, flatten, nerfDarts, shorthands } = load(
    "@npmcli/config/lib/definitions",
  ) as Record<string, unknown>;
  const config = new Config({
    definitions,
    flatten,
    nerfDarts,
    shorthands,
    npmPath: npm_path,
    argv: [process.execPath, "npm", ...argv],
    env: { ...process.env }, // load 会写回 npm_config_*，副本保护根进程环境
    cwd,
    warn: false,
  });
  await config.load();
  const command = deref(config.parsedArgv.remain[0]) ?? "";
  const help = config.get("usage") || config.get("version");
  return {
    defaultRegistry:
      !help &&
      !config.get("offline") &&
      PACKAGE_COMMANDS.has(command) &&
      config.find("registry") === "default",
    writes: !help && !READ_ONLY_COMMANDS.has(command),
  };
}

/** `@lg/npm` 的公开入口，只在完成绑定的根进程中可用。 */
export const npm: NpmApi = Object.freeze({
  /** 返回宿主准备的共享工程，文件参数可据此定位。 */
  get directory() {
    return npm_configuration().nodeRoot;
  },
  /** 只读检查共享工程 node_modules 的实际安装版本，返回缺失或版本不满足要求的 spec。 */
  missing(specs: readonly string[]): string[] {
    const items = command_arguments(specs, "npm.missing", { rejectBlank: true });
    const { agentNpmCliDirectory, nodeRoot } = npm_configuration();
    return find_missing_npm_specs(nodeRoot, agentNpmCliDirectory, items);
  },
  /** 入队前固定参数，取包命令缺省 `registry` 时就地探活选源。 */
  async run(args: readonly string[]): Promise<void> {
    const argv = command_arguments(args, "npm");
    const { agentNpmCliDirectory: npm_path, nodeRoot } = npm_configuration();
    await enqueue(async () => {
      // 只在没有任何配置层设置 registry 时注入，环境变量因此不会压过用户声明。
      const { defaultRegistry, writes } = await inspect_command(npm_path, argv, nodeRoot);
      const env = defaultRegistry
        ? {
            ...process.env,
            npm_config_registry: NPM_REGISTRIES[await select_package_source(NPM_PROBE_URLS, "GET")],
          }
        : undefined;
      const release = writes ? await acquire_workspace_resource("npm") : undefined;
      try {
        await run_command(
          "npm",
          process.execPath,
          [path.join(npm_path, "bin/npm-cli.js"), ...argv],
          {
            cwd: nodeRoot,
            ...(env === undefined ? {} : { env }),
          },
        );
      } finally {
        await release?.();
      }
    });
  },
});
