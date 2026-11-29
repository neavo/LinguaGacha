import child_process from "node:child_process";
import path from "node:path";

import { default_native_fs } from "./native-fs";

export type Aria2Spawn = typeof child_process.spawn;

export type Aria2DownloadProgress = Readonly<{
  downloaded_bytes: number;
  total_bytes: number | null;
  progress_percent: number;
}>;

export type Aria2DownloadOptions = Readonly<{
  target_path: string;
  temporary_path?: string;
  urls: readonly string[];
  sha256?: string | null;
  server_stat_path: string;
  executable_path?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  on_progress?: (progress: Aria2DownloadProgress) => void;
  on_output?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
  spawn?: Aria2Spawn;
}>;

const ARIA2_OPTIONS = Object.freeze([
  "--no-conf",
  "--continue=true",
  "--auto-file-renaming=false",
  "--allow-overwrite=true",
  "--file-allocation=none",
  "--check-integrity=true",
  "--uri-selector=adaptive",
  "--split=8",
  "--max-connection-per-server=4",
  "--min-split-size=4M",
  "--connect-timeout=5",
  "--timeout=15",
  "--lowest-speed-limit=32K",
  "--max-tries=5",
  "--retry-wait=1",
  "--server-stat-timeout=86400",
  "--human-readable=false",
  "--summary-interval=1",
  "--show-console-readout=true",
  "--truncate-console-readout=false",
  "--console-log-level=warn",
  "--enable-color=false",
]);
const ARIA2_CHECKSUM_FAILED = 32;
const OUTPUT_TAIL_LENGTH = 16 * 1024;
const ARIA2_PROGRESS = /(\d+)B\/(\d+)B\(\d+%\)/u;

/** aria2 退出码 32 表示下载完成但摘要校验失败。 */
class Aria2ChecksumError extends Error {}

/** 返回随包、只读的 aria2 命令目录。 */
export function resolve_aria2_directory(runtime_directory: string): string {
  return path.join(runtime_directory, "bin", `${process.platform}-${process.arch}`, "aria2");
}

/** 返回当前宿主平台随包的 aria2c 可执行文件。 */
export function resolve_aria2_executable(runtime_directory: string): string {
  return path.join(
    resolve_aria2_directory(runtime_directory),
    process.platform === "win32" ? "aria2c.exe" : "aria2c",
  );
}

/**
 * 以同一任务编排多个镜像，校验失败时逐源重试；只有成功结果才发布到目标路径。
 * 普通网络失败保留断点文件，摘要失败清理已确认错误的内容。
 */
export async function download_with_aria2(options: Aria2DownloadOptions): Promise<void> {
  if (options.urls.length === 0) throw new Error("aria2 download requires at least one URL.");
  options.signal?.throwIfAborted();

  const temporary_path = options.temporary_path ?? `${options.target_path}.part`;
  await Promise.all([
    default_native_fs.make_dir_async(path.dirname(options.target_path)),
    default_native_fs.make_dir_async(path.dirname(temporary_path)),
  ]);
  if (!default_native_fs.exists(options.server_stat_path))
    await default_native_fs.write_file(options.server_stat_path, "");

  const run = (urls: readonly string[]): Promise<void> => run_aria2(options, temporary_path, urls);
  try {
    await run(options.urls);
  } catch (error) {
    if (!(error instanceof Aria2ChecksumError)) throw error;
    options.signal?.throwIfAborted();
    if (options.urls.length <= 1) {
      remove_download_parts(temporary_path);
      throw error;
    }

    let failure: unknown = error;
    for (const url of options.urls) {
      options.signal?.throwIfAborted();
      remove_download_parts(temporary_path);
      try {
        await run([url]);
        failure = undefined;
        break;
      } catch (retry_error) {
        options.signal?.throwIfAborted();
        failure = retry_error;
      }
    }
    if (failure !== undefined) {
      remove_download_parts(temporary_path);
      throw failure;
    }
  }

  options.signal?.throwIfAborted();
  default_native_fs.rename(temporary_path, options.target_path);
}

/** 每次尝试使用独立输入文件；下载残件的生命周期由上层重试语义决定。 */
async function run_aria2(
  options: Aria2DownloadOptions,
  temporary_path: string,
  urls: readonly string[],
): Promise<void> {
  const input_path = `${temporary_path}.input`;
  const checksum = options.sha256 ? `  checksum=sha-256=${options.sha256}\n` : "";
  await default_native_fs.write_file(
    input_path,
    `${urls.join("\t")}\n  dir=${path.dirname(temporary_path)}\n  out=${path.basename(temporary_path)}\n${checksum}`,
  );

  try {
    options.signal?.throwIfAborted();
    await spawn_aria2(options, input_path, urls);
  } finally {
    default_native_fs.unlink(input_path, { force: true });
  }
}

/** 统一处理输出转发、进度解析、取消和退出码映射。 */
function spawn_aria2(
  options: Aria2DownloadOptions,
  input_path: string,
  urls: readonly string[],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let output_tail = "";
    let progress_buffer = "";
    let settled = false;
    const child = (options.spawn ?? child_process.spawn)(
      options.executable_path ?? "aria2c",
      [
        ...ARIA2_OPTIONS,
        `--server-stat-if=${options.server_stat_path}`,
        `--server-stat-of=${options.server_stat_path}`,
        `--input-file=${input_path}`,
      ],
      {
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const append_output = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      options.on_output?.(stream, chunk);
      output_tail = (output_tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_LENGTH);
      if (stream !== "stdout") return;
      progress_buffer += chunk.toString("utf8");
      const lines = progress_buffer.split(/[\r\n]/u);
      progress_buffer = lines.pop() ?? "";
      for (const line of lines) report_progress(line, options.on_progress);
    };
    child.stdout?.on("data", (chunk: Buffer) => append_output("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append_output("stderr", chunk));

    const on_abort = (): void => {
      child.kill();
    };
    options.signal?.addEventListener("abort", on_abort, { once: true });
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", on_abort);
      if (error === undefined) resolve();
      else reject(error);
    };
    child.once("error", (cause) => finish(new Error("aria2c could not start.", { cause })));
    child.once("close", (exit_code) => {
      report_progress(progress_buffer, options.on_progress);
      if (options.signal?.aborted) finish(options.signal.reason);
      else if (exit_code === 0) finish();
      else if (exit_code === ARIA2_CHECKSUM_FAILED)
        finish(
          new Aria2ChecksumError(
            `Checksum mismatch for ${path.basename(options.target_path)}: ${urls.join(" | ")}`,
          ),
        );
      else
        finish(
          new Error(
            `Download of ${path.basename(options.target_path)} failed (aria2 ${String(exit_code)}): ${urls.join(" | ")}\n${output_tail}`,
          ),
        );
    });
    if (options.signal?.aborted) on_abort();
  });
}

/** 从 aria2 控制台行读取字节进度，完成发布前最多报告 99.99%。 */
function report_progress(line: string, report: Aria2DownloadOptions["on_progress"]): void {
  if (report === undefined) return;
  const match = line.match(ARIA2_PROGRESS);
  if (match === null) return;
  const downloaded_bytes = Number(match[1]);
  const raw_total = Number(match[2]);
  const total_bytes = raw_total > 0 ? raw_total : null;
  report({
    downloaded_bytes,
    total_bytes,
    progress_percent:
      total_bytes === null
        ? 0
        : Math.min(99.99, Math.max(0, (downloaded_bytes / total_bytes) * 100)),
  });
}

/** 摘要失败时同时删除数据和 aria2 断点元数据。 */
function remove_download_parts(temporary_path: string): void {
  default_native_fs.unlink(temporary_path, { force: true });
  default_native_fs.unlink(`${temporary_path}.aria2`, { force: true });
}
