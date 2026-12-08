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

type ContentRange = Readonly<{ start: number; end: number; total: number | null }>;
type ProbeResult = Readonly<{ url: string; index: number; bps: number }>;
type WritePlan = Readonly<{
  append: boolean;
  total_bytes: number | null;
  expected_body_bytes: number | null;
  range_end: number | null;
}>;

const MIRROR_PROBE_BYTES = 4 * 1024 * 1024; // 跨过 TCP 慢启动与首包突发，采样真实下行带宽。
const MIRROR_PROBE_WARMUP_BYTES = 128 * 1024; // 跳过建连与初始突发字节后再启动净吞吐计时。
const MIRROR_PROBE_SAMPLE_MS = 1_500; // 单源净吞吐采样窗口上限。
const MIRROR_PROBE_TOTAL_TIMEOUT_MS = 8_000; // 覆盖跨海 302 冷建连，同时封顶黑洞源等待。
const MIRROR_PROBE_SMALL_FILE_BYTES = 1 * 1024 * 1024; // 小文件无需测速对比，直接早退。
const MIRROR_PROBE_FAST_ENOUGH_BPS = 4 * 1024 * 1024; // 读满探针且净速达标即提前胜出。
const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 固定分块尺寸，平衡请求开销与顺序落盘粒度。
const CHUNK_CONCURRENCY = 4; // 独立 HTTP/1.1 连接并发数。
const MAX_WINDOW_CHUNKS = 8; // 内存滑动窗口硬上限（16 MB），防止慢队头导致缓冲膨胀。
const STALL_TIMEOUT_MS = 15_000; // 建连与单块读流共用同一停滞超时。
const PROGRESS_INTERVAL_MS = 100; // 节流高频 chunk，避免刷爆进度回调。
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu; // HTTP 206 Content-Range 响应头格式。
const REDIRECT_REFRESH_STATUSES = new Set([401, 403, 410]); // 临时签名直链失效时触发原址刷新。

/** 下载完成但摘要校验不符，需要清理断点并按需重下。 */
class DownloadChecksumError extends Error {}

/**
 * 先并行探查各镜像的净下行吞吐并排序，再按序下载。
 * 大文件支持 Range 时并发拉块并严格顺序追加至唯一 `.part` 文件；
 * 网络失败或断流保留断点换源续传，提供摘要时校验通过后才原子发布。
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
    let resumed = read_existing_size(temporary_path) > 0; // 摘要失败时据此决定是否同源从零重试。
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

/** 并行探查各镜像跳过建连与热身后的净下行速率并排序；全失败时退回原序。 */
async function order_mirror_urls(
  urls: readonly string[],
  fetch_fn: MirrorFetch,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (urls.length === 1) return urls;
  const early_stop = new AbortController();
  const timeout_abort = new AbortController();
  const timer = setTimeout(
    () => timeout_abort.abort(new Error("Mirror probe timed out.")),
    MIRROR_PROBE_TOTAL_TIMEOUT_MS,
  );
  const signals = [early_stop.signal, timeout_abort.signal];
  if (signal !== undefined) signals.push(signal);
  const probe_signal = AbortSignal.any(signals);

  const settled = await Promise.allSettled(
    urls.map((url, index) =>
      probe_mirror(url, index, fetch_fn, probe_signal, signal, () => early_stop.abort()),
    ),
  ).finally(() => {
    clearTimeout(timer);
    early_stop.abort();
  });
  signal?.throwIfAborted();

  const ranked = settled
    .filter(
      (item): item is PromiseFulfilledResult<ProbeResult> =>
        item.status === "fulfilled" && item.value !== null,
    )
    .map((item) => item.value)
    .sort((left, right) => right.bps - left.bps || left.index - right.index);
  if (ranked.length === 0) return urls;

  const ordered = ranked.map((item) => item.url);
  for (const url of urls) {
    if (!ordered.includes(url)) ordered.push(url);
  }
  return ordered;
}

/** 测量单个镜像跳过建连与前段热身后的净吞吐，与下载阶段完全解耦。 */
async function probe_mirror(
  url: string,
  index: number,
  fetch_fn: MirrorFetch,
  probe_signal: AbortSignal,
  external_signal: AbortSignal | undefined,
  trigger_early_stop: () => void,
): Promise<ProbeResult | null> {
  let response: Response;
  try {
    response = await fetch_fn(url, {
      cache: "no-store",
      headers: { Range: `bytes=0-${MIRROR_PROBE_BYTES - 1}` },
      signal: probe_signal,
    });
  } catch (error) {
    if (external_signal?.aborted) throw external_signal.reason;
    void error; // 探针只负责排序，网络错误留待正式下载报告。
    return null;
  }

  if (!response.ok || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }

  const total_bytes = parse_response_total_bytes(response);
  if (total_bytes !== null && total_bytes < MIRROR_PROBE_SMALL_FILE_BYTES) {
    void response.body.cancel().catch(() => undefined);
    trigger_early_stop();
    return { url, index, bps: Number.POSITIVE_INFINITY };
  }

  const reader = response.body.getReader();
  const body_start = Date.now();
  let total_received = 0;
  let measured_bytes = 0;
  let measure_start: number | null = null;
  let stream_done = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        stream_done = true;
        break;
      }
      if (value.byteLength === 0) continue;
      total_received += value.byteLength;
      if (measure_start === null) {
        if (total_received >= MIRROR_PROBE_WARMUP_BYTES) {
          measure_start = Date.now();
          measured_bytes = total_received - MIRROR_PROBE_WARMUP_BYTES;
        }
      } else {
        measured_bytes += value.byteLength;
      }
      if (
        total_received >= MIRROR_PROBE_BYTES ||
        (measure_start !== null && Date.now() - measure_start >= MIRROR_PROBE_SAMPLE_MS)
      ) {
        break;
      }
    }
  } catch (error) {
    if (external_signal?.aborted) throw external_signal.reason;
    void error; // 总时间帽或他源早退中止读流时，保留已收到的部分样本参与排序。
  } finally {
    void reader.cancel().catch(() => undefined);
  }

  if (total_received === 0) return null;
  if (stream_done && total_received < MIRROR_PROBE_SMALL_FILE_BYTES) {
    trigger_early_stop();
    return { url, index, bps: Number.POSITIVE_INFINITY };
  }
  const now = Date.now();
  const bps =
    measure_start !== null && measured_bytes > 0
      ? (measured_bytes * 1_000) / Math.max(1, now - measure_start)
      : (total_received * 1_000) / Math.max(1, now - body_start);
  if (total_received >= MIRROR_PROBE_BYTES && bps >= MIRROR_PROBE_FAST_ENOUGH_BPS) {
    trigger_early_stop();
  }
  return { url, index, bps };
}

/**
 * 按现有断点发起首块请求：服务端不支持 Range 或首块即完整时直接单流完成，
 * 否则复用跳转直链以滑动窗口并发拉取剩余分块并严格顺序追加至 `.part`。
 */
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

  let response: Response;
  try {
    response = await with_stall_timeout(attempt, options.url, () =>
      options.fetch_fn(options.url, {
        cache: "no-store",
        headers: { Range: `bytes=${existing_size}-${existing_size + CHUNK_SIZE_BYTES - 1}` },
        signal: request_signal,
      }),
    );
  } catch (error) {
    throw resolve_attempt_error(error, options.signal, attempt.signal);
  }

  // 断点长度已达或超过远端大小时交由外层摘要校验裁决；无摘要时仅精确匹配总长才视为完成。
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
  let committed_bytes = plan.append ? existing_size : 0;
  let received_body_bytes = 0;
  let last_progress_at = 0;
  const emit_progress = (downloaded_bytes: number): void => {
    if (options.on_progress === undefined) return;
    const now = Date.now();
    if (now - last_progress_at < PROGRESS_INTERVAL_MS) return;
    last_progress_at = now;
    report_progress(downloaded_bytes, plan.total_bytes, options.on_progress);
  };

  try {
    try {
      for (;;) {
        const step = await with_stall_timeout(attempt, options.url, () => reader.read());
        if (step.done) break;
        const chunk = step.value;
        if (chunk.byteLength === 0) continue;

        await write_all(handle, chunk);
        committed_bytes += chunk.byteLength;
        received_body_bytes += chunk.byteLength;
        emit_progress(committed_bytes);
      }
      if (plan.expected_body_bytes !== null && received_body_bytes < plan.expected_body_bytes) {
        throw new Error(
          `Truncated download (${received_body_bytes}/${plan.expected_body_bytes} bytes): ${options.url}`,
        );
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }

    if (
      plan.range_end !== null &&
      plan.total_bytes !== null &&
      plan.range_end + 1 < plan.total_bytes
    ) {
      await download_remaining_chunks({
        original_url: options.url,
        resolved_url: response.url || options.url,
        start_offset: plan.range_end + 1,
        total_bytes: plan.total_bytes,
        committed_bytes,
        handle,
        fetch_fn: options.fetch_fn,
        attempt,
        request_signal,
        emit_progress,
      });
    }
  } catch (error) {
    throw resolve_attempt_error(error, options.signal, attempt.signal);
  } finally {
    await handle.close();
  }
}

/** 以固定分块和有界内存窗口并发拉取剩余区间，队头就绪后单通道顺序落盘。 */
async function download_remaining_chunks(options: {
  original_url: string;
  resolved_url: string;
  start_offset: number;
  total_bytes: number;
  committed_bytes: number;
  handle: NativeFileHandle;
  fetch_fn: MirrorFetch;
  attempt: AbortController;
  request_signal: AbortSignal;
  emit_progress: (downloaded_bytes: number) => void;
}): Promise<void> {
  const chunk_count = Math.ceil((options.total_bytes - options.start_offset) / CHUNK_SIZE_BYTES);
  const concurrency = Math.min(CHUNK_CONCURRENCY, chunk_count);
  const completed = new Map<number, Uint8Array>(); // 等待队头落盘的已完成分块缓冲。
  const window_waiters = new Set<() => void>(); // 窗口满时挂起的 worker 唤醒集合。
  let resolved_url = options.resolved_url; // 复用 302 跳转后的直链，过期时由单块刷新。
  let next_index = 0; // 下一个待派发的分块序号。
  let commit_index = 0; // 下一个待顺序落盘的队头分块序号。
  let committed_bytes = options.committed_bytes; // 已顺序写入 `.part` 的字节数。
  let in_flight_bytes = 0; // 在途与缓冲中尚未落盘的实时字节数。
  let failure: unknown = undefined;
  let flush_promise: Promise<void> = Promise.resolve(); // 串行化落盘链，防止同句柄并发写乱偏移。

  const wake_waiters = (): void => {
    for (const wake of window_waiters) wake();
    window_waiters.clear();
  };
  const fail_attempt = (error: unknown): void => {
    if (failure === undefined) failure = error;
    if (!options.attempt.signal.aborted) options.attempt.abort(error);
    wake_waiters();
  };
  const flush_committed = (): Promise<void> => {
    flush_promise = flush_promise.then(async () => {
      try {
        while (!options.request_signal.aborted && completed.has(commit_index)) {
          const buffer = completed.get(commit_index)!;
          completed.delete(commit_index);
          await write_all(options.handle, buffer);
          committed_bytes += buffer.byteLength;
          in_flight_bytes -= buffer.byteLength;
          commit_index += 1;
          wake_waiters();
        }
      } catch (error) {
        fail_attempt(error);
      }
    });
    return flush_promise;
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      while (!options.request_signal.aborted && next_index - commit_index >= MAX_WINDOW_CHUNKS) {
        await new Promise<void>((resolve) => window_waiters.add(resolve));
      }
      if (options.request_signal.aborted || next_index >= chunk_count) return;
      const index = next_index++;
      const chunk_start = options.start_offset + index * CHUNK_SIZE_BYTES;
      const chunk_end = Math.min(options.total_bytes - 1, chunk_start + CHUNK_SIZE_BYTES - 1);
      try {
        const result = await fetch_range_chunk({
          original_url: options.original_url,
          resolved_url,
          start: chunk_start,
          end: chunk_end,
          fetch_fn: options.fetch_fn,
          attempt: options.attempt,
          signal: options.request_signal,
          on_bytes: (count) => {
            in_flight_bytes += count;
            options.emit_progress(committed_bytes + in_flight_bytes);
          },
        });
        resolved_url = result.resolved_url;
        if (options.request_signal.aborted) return;
        completed.set(index, result.buffer);
        await flush_committed();
      } catch (error) {
        fail_attempt(error);
        return;
      }
    }
  };

  options.request_signal.addEventListener("abort", wake_waiters, { once: true });
  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await flush_promise;
    if (failure !== undefined) throw failure;
    if (options.request_signal.aborted) throw options.request_signal.reason;
  } finally {
    options.request_signal.removeEventListener("abort", wake_waiters);
    wake_waiters();
  }
}

/** 拉取单个字节范围分块；临时签名直链失效时回退原始地址刷新一次跳转目标。 */
async function fetch_range_chunk(options: {
  original_url: string;
  resolved_url: string;
  start: number;
  end: number;
  fetch_fn: MirrorFetch;
  attempt: AbortController;
  signal: AbortSignal;
  on_bytes: (count: number) => void;
}): Promise<Readonly<{ buffer: Uint8Array; resolved_url: string }>> {
  const expected_length = options.end - options.start + 1;
  const headers = { Range: `bytes=${options.start}-${options.end}` };
  let target_url = options.resolved_url;
  let resolved_url = options.resolved_url;
  let response = await with_stall_timeout(options.attempt, target_url, () =>
    options.fetch_fn(target_url, { cache: "no-store", headers, signal: options.signal }),
  );

  if (REDIRECT_REFRESH_STATUSES.has(response.status) && target_url !== options.original_url) {
    void response.body?.cancel().catch(() => undefined);
    target_url = options.original_url;
    response = await with_stall_timeout(options.attempt, target_url, () =>
      options.fetch_fn(target_url, { cache: "no-store", headers, signal: options.signal }),
    );
    if (response.ok && response.url) resolved_url = response.url;
  }

  const range =
    response.status === 206 ? parse_content_range(response.headers.get("content-range")) : null;
  if (
    response.body === null ||
    range === null ||
    range.start !== options.start ||
    range.end !== options.end
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Chunk download failed (HTTP ${response.status}): ${target_url}`);
  }

  const buffer = new Uint8Array(expected_length);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const step = await with_stall_timeout(options.attempt, target_url, () => reader.read());
      if (step.done) break;
      const piece = step.value;
      if (piece.byteLength === 0) continue;
      if (offset + piece.byteLength > expected_length) {
        throw new Error(`Unexpected chunk length: ${target_url}`);
      }
      buffer.set(piece, offset);
      offset += piece.byteLength;
      options.on_bytes(piece.byteLength);
    }
    if (offset !== expected_length) {
      throw new Error(`Truncated chunk (${offset}/${expected_length} bytes): ${target_url}`);
    }
    return { buffer, resolved_url };
  } finally {
    void reader.cancel().catch(() => undefined);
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

/** 206 校验起点与断点一致（起点 > 0 追加，为 0 覆盖），200 整包覆盖，其它状态失败。 */
function resolve_write_plan(response: Response, existing_size: number, url: string): WritePlan {
  if (response.status === 206) {
    const range = parse_content_range(response.headers.get("content-range"));
    if (range === null || range.start !== existing_size) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Unexpected Content-Range for offset ${existing_size}: ${url}`);
    }
    return {
      append: existing_size > 0,
      total_bytes: range.total,
      expected_body_bytes: range.end - range.start + 1,
      range_end: range.end,
    };
  }
  if (response.status === 200) {
    const content_length = parse_content_length(response.headers.get("content-length"));
    return {
      append: false,
      total_bytes: content_length,
      expected_body_bytes: content_length,
      range_end: null,
    };
  }
  void response.body?.cancel().catch(() => undefined);
  throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
}

/** 统一解析 HTTP 206 的 Content-Range 头。 */
function parse_content_range(header: string | null): ContentRange | null {
  if (header === null) return null;
  const match = header.match(CONTENT_RANGE);
  if (match === null) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  const total = match[3] === "*" ? null : parse_content_length(match[3] ?? null);
  return { start, end, total };
}

/** 从探针响应头解析整文件总长：206 只认 Content-Range 总长，200 认 Content-Length。 */
function parse_response_total_bytes(response: Response): number | null {
  if (response.status === 206)
    return parse_content_range(response.headers.get("content-range"))?.total ?? null;
  if (response.status === 200) return parse_content_length(response.headers.get("content-length"));
  return null;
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
