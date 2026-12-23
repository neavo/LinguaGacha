import path from "node:path";
import type { BackendWorkerExecution } from "../backend/worker/worker-execution";
import { read_json_string } from "../domain/json";
import { default_native_fs as fs } from "../native/native-fs";
import { build_cli_help, flush_cli_output, write_stderr, write_stdout } from "./cli-output";
import { CLIUsageError, parse_cli_args } from "./cli-parser";

/** 帮助和版本可直接退出。只有任务需要加载 Electron 宿主并沿用产品入口指定的线程配置。 */
export async function run_cli_entry(
  argv: string[],
  app_root: string,
  worker_execution: BackendWorkerExecution,
): Promise<number> {
  try {
    const options = parse_cli_args(argv);
    if (options.command === "help") {
      write_stdout(build_cli_help());
      return 0;
    }
    if (options.command === "version") {
      write_stdout(read_cli_version(app_root));
      return 0;
    }

    const { run_cli_command } = await import("./cli-runner");
    return await run_cli_command(app_root, options, worker_execution);
  } catch (error) {
    if (error instanceof CLIUsageError) {
      write_stderr(error.message);
      write_stderr(build_cli_help());
      return 2;
    }
    write_stderr(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    // 产品入口会立即退出进程，两个输出通道都必须先排空。
    await Promise.all([flush_cli_output(process.stdout), flush_cli_output(process.stderr)]);
  }
}

/** 发布包从 `version.txt` 读取版本，开发环境回退到 `package.json`。 */
function read_cli_version(app_root: string): string {
  const version_path = path.join(app_root, "version.txt");
  if (fs.exists(version_path)) {
    return fs.read_text_file(version_path, "utf-8").trim();
  }
  const package_path = path.join(process.cwd(), "package.json");
  if (fs.exists(package_path)) {
    const package_json = JSON.parse(fs.read_text_file(package_path, "utf-8")) as {
      version?: unknown;
    };
    return read_json_string(package_json.version, "0.0.0");
  }
  return "0.0.0";
}
