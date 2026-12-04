import { createHash } from "node:crypto";
import path from "node:path";

import { default_native_fs } from "./native-fs";

type MirrorFetch = (url: string, init?: RequestInit) => Promise<Response>;
type NativeFileHandle = Awaited<ReturnType<typeof default_native_fs.open_file>>;

export type DownloadProgress = Readonly<{
  downloaded_bytes: number;
  total_bytes: number | null;
  progress_percent: number;
}>;

export type DownloadOptions = Readonly<{
  target_path: string;
  temporary_name?: string; // 断点留在目标目录，校验通过后可原子发布。
  urls: readonly string[];
  sha256?: string; // 传入时在落盘后校验摘要，不符则清理断点重试。
  fetch?: MirrorFetch;
  signal?: AbortSignal;
  on_progress?: (progress: DownloadProgress) => void;
}>;

const MIRROR_PROBE_BYTES = 256 * 1024; // 选源同时考虑建连和首段下行速度。
const MIRROR_PROBE_TIMEOUT_MS = 5_000; // 限制选源给下载增加的等待。
const STALL_TIMEOUT_MS = 15_000; // 建连与单块读流共用同一停滞超时。
const PROGRESS_INTERVAL_MS = 100; // 节流高频 chunk，避免刷爆进度回调。
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu;

/** 下载完成但摘要校验不符，需要清理断点并按需重下。 */
class DownloadChecksumError extends Error {}

/**
 * 优先从当前网络下最先读完探针的镜像单流下载。
 * 网络失败或断流时保留断点并换源续传，提供摘要时校验通过后才原子发布。
 */
export async function download(options: DownloadOptions): Promise<void> {
  if (options.urls.length === 0) throw new Error("Download requires at least one URL.");
  options.signal?.throwIfAborted();

  const fetch_fn = options.fetch ?? globalThis.fetch;
  const expected_sha256 = options.sha256?.toLowerCase();
  const directory = path.dirname(options.target_path);
  const temporary_path = path.join(
    directory,
    options.temporary_name ?? `${path.basename(options.target_path)}.part`,
  );
  await default_native_fs.make_dir_async(directory);
  const urls = await order_mirror_urls(options.urls, fetch_fn, options.signal);

  let failure: unknown;
  next_mirror: for (const url of urls) {
    let resumed = read_existing_size(temporary_path) > 0; // 记录是否沿用旧断点，摘要失败时据此决定是否同源重来。
    for (;;) {
      try {
        await download_single_mirror({
          url,
          temporary_path,
          fetch_fn,
          has_checksum: expected_sha256 !== undefined,
          signal: options.signal,
          on_progress: options.on_progress,
        });
        if (expected_sha256 !== undefined) {
          const actual_sha256 = await compute_file_sha256(temporary_path);
          if (actual_sha256 !== expected_sha256) {
            throw new DownloadChecksumError(
              `Checksum mismatch for ${path.basename(options.target_path)}: ${url}`,
            );
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        failure = error;
        if (!(error instanceof DownloadChecksumError)) continue next_mirror;
        default_native_fs.unlink(temporary_path, { force: true });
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

/** 各镜像用同一次有界 GET 测量首段读取耗时，探测失败时按原序尝试。 */
async function order_mirror_urls(
  urls: readonly string[],
  fetch_fn: MirrorFetch,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (urls.length === 1) return urls;
  const race = new AbortController();
  const signals = [race.signal, AbortSignal.timeout(MIRROR_PROBE_TIMEOUT_MS)];
  if (signal !== undefined) signals.push(signal);
  const probe_signal = AbortSignal.any(signals);
  const winner = await Promise.any(urls.map((url) => probe_mirror(url, fetch_fn, probe_signal)))
    .catch(() => undefined) // 探针只决定顺序，下载错误由正式请求报告。
    .finally(() => race.abort());
  signal?.throwIfAborted();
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

/** 单流按现有断点续传并落盘，只负责传输与截断检测，不参与摘要校验。 */
async function download_single_mirror(options: {
  url: string;
  temporary_path: string;
  fetch_fn: MirrorFetch;
  has_checksum: boolean;
  signal: AbortSignal | undefined;
  on_progress: ((progress: DownloadProgress) => void) | undefined;
}): Promise<void> {
  const existing_size = read_existing_size(options.temporary_path);
  const attempt = new AbortController();
  const request_signal =
    options.signal === undefined
      ? attempt.signal
      : AbortSignal.any([options.signal, attempt.signal]);
  const headers: Record<string, string> =
    existing_size > 0 ? { Range: `bytes=${existing_size}-` } : {};

  let response: Response;
  try {
    response = await with_stall_timeout(attempt, options.url, () =>
      options.fetch_fn(options.url, { cache: "no-store", headers, signal: request_signal }),
    );
  } catch (error) {
    throw resolve_attempt_error(error, options.signal, attempt.signal);
  }

  // 断点长度已达或超过远端大小时，交由外层摘要校验裁决；无摘要时仅精确匹配总长才视为完成。
  if (response.status === 416 && existing_size > 0) {
    void response.body?.cancel().catch(() => undefined);
    if (options.has_checksum) return;
    if (response.headers.get("content-range")?.trim().toLowerCase() === `bytes */${existing_size}`)
      return;
    default_native_fs.unlink(options.temporary_path, { force: true });
    throw new Error(`Unsatisfiable range (${response.status}): ${options.url}`);
  }

  const plan = resolve_write_plan(response, existing_size, options.url);
  if (response.body === null) throw new Error(`Empty response body: ${options.url}`);

  const handle = await default_native_fs.open_file(options.temporary_path, plan.append ? "a" : "w");
  const reader = response.body.getReader();
  let downloaded_bytes = plan.append ? existing_size : 0;
  let received_body_bytes = 0;
  let last_progress_at = 0;

  try {
    for (;;) {
      const step = await with_stall_timeout(attempt, options.url, () => reader.read());
      if (step.done) break;
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;

      await write_all(handle, chunk);
      downloaded_bytes += chunk.byteLength;
      received_body_bytes += chunk.byteLength;

      const now = Date.now();
      if (options.on_progress !== undefined && now - last_progress_at >= PROGRESS_INTERVAL_MS) {
        last_progress_at = now;
        report_progress(downloaded_bytes, plan.total_bytes, options.on_progress);
      }
    }

    if (plan.expected_body_bytes !== null && received_body_bytes < plan.expected_body_bytes) {
      throw new Error(
        `Truncated download (${received_body_bytes}/${plan.expected_body_bytes} bytes): ${options.url}`,
      );
    }
  } catch (error) {
    throw resolve_attempt_error(error, options.signal, attempt.signal);
  } finally {
    void reader.cancel().catch(() => undefined);
    await handle.close();
  }
}

/** 单步网络等待超时后中止本次镜像尝试，由外层保留断点并换源。 */
async function with_stall_timeout<T>(
  attempt: AbortController,
  url: string,
  task: () => Promise<T>,
): Promise<T> {
  const timer = setTimeout(
    () => attempt.abort(new Error(`Download stalled for ${STALL_TIMEOUT_MS}ms: ${url}`)),
    STALL_TIMEOUT_MS,
  );
  try {
    return await task();
  } finally {
    clearTimeout(timer);
  }
}

/** 外部取消原因优先于内部超时原因透传给调用方。 */
function resolve_attempt_error(
  error: unknown,
  external_signal: AbortSignal | undefined,
  attempt_signal: AbortSignal,
): unknown {
  if (external_signal?.aborted) return external_signal.reason;
  if (attempt_signal.aborted) return attempt_signal.reason;
  return error;
}

/** 仅在服务端明确返回匹配的 206 范围时追加写入，200 覆盖重下，其它状态直接失败。 */
function resolve_write_plan(
  response: Response,
  existing_size: number,
  url: string,
): Readonly<{
  append: boolean;
  total_bytes: number | null;
  expected_body_bytes: number | null;
}> {
  if (response.status === 206 && existing_size > 0) {
    const header = response.headers.get("content-range") ?? "";
    const match = header.match(CONTENT_RANGE);
    const start = match === null ? NaN : Number(match[1]);
    const end = match === null ? NaN : Number(match[2]);
    if (match === null || start !== existing_size || end < start) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Unexpected Content-Range (${header}) for offset ${existing_size}: ${url}`);
    }
    return {
      append: true,
      total_bytes: match[3] === "*" ? null : Number(match[3]),
      expected_body_bytes: end - start + 1,
    };
  }

  if (response.status === 200) {
    const content_length = parse_content_length(response.headers.get("content-length"));
    return { append: false, total_bytes: content_length, expected_body_bytes: content_length };
  }

  void response.body?.cancel().catch(() => undefined);
  throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
}

/** 解析正整数 Content-Length，缺失或非法时回退为未知总长。 */
function parse_content_length(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 读取已有断点文件长度，缺失时返回 0。 */
function read_existing_size(file_path: string): number {
  return default_native_fs.exists(file_path) ? default_native_fs.stat(file_path).size : 0;
}

/** 循环写入完整缓冲区，覆盖底层短写边界。 */
async function write_all(handle: NativeFileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

/** 流式计算落盘文件的 SHA-256，避免将大文件整包读入内存。 */
async function compute_file_sha256(file_path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of default_native_fs.create_read_stream(file_path)) {
    hash.update(chunk as Uint8Array);
  }
  return hash.digest("hex");
}

/** 完成发布前最多报告 99.99%，最终 100% 由调用方在发布后统一上报。 */
function report_progress(
  downloaded_bytes: number,
  total_bytes: number | null,
  report: (progress: DownloadProgress) => void,
): void {
  report({
    downloaded_bytes,
    total_bytes,
    progress_percent:
      total_bytes === null
        ? 0
        : Math.min(99.99, Math.max(0, (downloaded_bytes / total_bytes) * 100)),
  });
}
