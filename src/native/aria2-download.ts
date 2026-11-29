import child_process from "node:child_process";
import path from "node:path";

import { default_native_fs } from "./native-fs";

type MirrorFetch = (url: string, init?: RequestInit) => Promise<Response>;

type Aria2DownloadProgress = Readonly<{
  downloaded_bytes: number;
  total_bytes: number | null;
  progress_percent: number;
}>;

type Aria2DownloadOptions = Readonly<{
  target_path: string;
  temporary_name?: string; // 断点留在目标目录，校验通过后可原子发布。
  urls: readonly string[];
  sha256: string;
  fetch?: MirrorFetch;
  executable_path: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  on_progress?: (progress: Aria2DownloadProgress) => void;
  on_output?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
  spawn?: typeof child_process.spawn;
}>;

const ARIA2_OPTIONS = Object.freeze([
  "--no-conf",
  "--continue=true",
  "--auto-file-renaming=false",
  "--allow-overwrite=true",
  "--file-allocation=none",
  "--split=4",
  "--max-connection-per-server=4",
  "--min-split-size=4M",
  "--connect-timeout=5",
  "--timeout=15",
  "--lowest-speed-limit=32K",
  "--max-tries=2",
  "--retry-wait=1",
  "--human-readable=false",
  "--summary-interval=1",
  "--show-console-readout=true",
  "--truncate-console-readout=false",
  "--console-log-level=warn",
  "--enable-color=false",
]);
const ARIA2_CHECKSUM_FAILED = 32;
const MIRROR_PROBE_BYTES = 256 * 1024; // 选源同时考虑建连和首段下行速度。
const MIRROR_PROBE_TIMEOUT_MS = 5_000; // 限制选源给下载增加的等待。
const OUTPUT_TAIL_LENGTH = 16 * 1024;
const ARIA2_PROGRESS = /(\d+)B\/(\d+)B\(\d+%\)/u;

/** aria2 退出码 32 表示下载完成但摘要校验失败。 */
class Aria2ChecksumError extends Error {}

/** 返回当前宿主平台随包的 aria2c 可执行文件。 */
export function resolve_aria2_executable(bin_directory: string): string {
  return path.join(bin_directory, process.platform === "win32" ? "aria2c.exe" : "aria2c");
}

/**
 * 优先从当前网络下最先读完探针的镜像下载。
 * 网络失败时换源续传，只有摘要校验通过的文件才能发布。
 */
export async function download_with_aria2(options: Aria2DownloadOptions): Promise<void> {
  if (options.urls.length === 0) throw new Error("aria2 download requires at least one URL.");
  options.signal?.throwIfAborted();

  const directory = path.dirname(options.target_path);
  const temporary_path = path.join(
    directory,
    options.temporary_name ?? `${path.basename(options.target_path)}.part`,
  );
  await default_native_fs.make_dir_async(directory);
  const urls = await order_mirror_urls(
    options.urls,
    options.fetch ?? globalThis.fetch,
    options.signal,
  );
  let failure: unknown;
  next_mirror: for (const url of urls) {
    options.signal?.throwIfAborted();
    let resumed = default_native_fs.exists(temporary_path);
    for (;;) {
      try {
        await run_aria2(options, temporary_path, url);
      } catch (error) {
        options.signal?.throwIfAborted();
        failure = error;
        if (!(error instanceof Aria2ChecksumError)) continue next_mirror;
        remove_download_parts(temporary_path);
        // 旧断点可能混入其它镜像的数据，当前镜像可从零再试一次。
        if (!resumed) continue next_mirror;
        resumed = false;
        continue;
      }
      options.signal?.throwIfAborted();
      default_native_fs.rename(temporary_path, options.target_path);
      return;
    }
  }
  throw failure;
}

/** 各镜像用同一次有界 GET 测量首段读取耗时，探测失败时由 aria2 按原序尝试。 */
async function order_mirror_urls(
  urls: readonly string[],
  fetch_fn: MirrorFetch,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (urls.length === 1) return urls;
  signal?.throwIfAborted();
  const race = new AbortController();
  const signals = [race.signal, AbortSignal.timeout(MIRROR_PROBE_TIMEOUT_MS)];
  if (signal !== undefined) signals.push(signal);
  const probe_signal = AbortSignal.any(signals);
  const winner = await Promise.any(urls.map((url) => probe_mirror(url, fetch_fn, probe_signal)))
    .catch(() => undefined) // 探针只决定顺序，下载错误由 aria2 报告。
    .finally(() => race.abort());
  return winner === undefined ? urls : [winner, ...urls.filter((url) => url !== winner)];
}

/** 镜像可能忽略 Range，读满首段后立即取消，避免探针继续下载整包。 */
async function probe_mirror(
  url: string,
  fetch_fn: MirrorFetch,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch_fn(url, {
    cache: "no-store",
    headers: { Range: `bytes=0-${MIRROR_PROBE_BYTES - 1}` },
    signal,
  });
  if (!response.ok || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Mirror probe returned no usable response: ${response.status}`);
  }

  const reader = response.body.getReader();
  try {
    let received = 0;
    while (received < MIRROR_PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    if (received === 0) throw new Error("Mirror probe returned an empty body.");
    return url;
  } finally {
    // 取消可能与流关闭或信号中止竞争，无需等待取消完成才选出胜者。
    void reader.cancel().catch(() => undefined);
  }
}

/** 单镜像直接传给 aria2，由它检查摘要并在进程退出后交回断点文件。 */
function run_aria2(
  options: Aria2DownloadOptions,
  temporary_path: string,
  url: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let output_tail = "";
    let progress_buffer = "";
    let process_error: Error | undefined;
    const child = (options.spawn ?? child_process.spawn)(
      options.executable_path,
      [
        ...ARIA2_OPTIONS,
        `--dir=${path.dirname(temporary_path)}`,
        `--out=${path.basename(temporary_path)}`,
        `--checksum=sha-256=${options.sha256}`,
        "--",
        url,
      ],
      {
        env: options.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const append_output = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      options.on_output?.(stream, chunk);
      const output = chunk.toString("utf8");
      output_tail = (output_tail + output).slice(-OUTPUT_TAIL_LENGTH);
      if (stream !== "stdout" || options.on_progress === undefined) return;
      progress_buffer += output;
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
    // 等 close 确认输出管道已关闭，再换源或交付取消。
    child.on("error", (error) => {
      process_error = error;
    });
    child.once("close", (exit_code) => {
      options.signal?.removeEventListener("abort", on_abort);
      report_progress(progress_buffer, options.on_progress);
      if (options.signal?.aborted) reject(options.signal.reason);
      else if (process_error !== undefined)
        reject(new Error("aria2c process failed.", { cause: process_error }));
      else if (exit_code === 0) resolve();
      else if (exit_code === ARIA2_CHECKSUM_FAILED)
        reject(
          new Aria2ChecksumError(
            `Checksum mismatch for ${path.basename(options.target_path)}: ${url}`,
          ),
        );
      else
        reject(
          new Error(
            `Download of ${path.basename(options.target_path)} failed (aria2 ${String(exit_code)}): ${url}\n${output_tail}`,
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
