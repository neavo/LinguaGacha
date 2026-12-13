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
  on_mirror?: (url: string) => void; // 每次开始尝试镜像源时通知，用于记录实际选源与切源。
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

const MIRROR_PROBE_BYTES = 8 * 1024 * 1024; // 覆盖高带宽源的稳定采样，同时封顶单源探针流量。
const MIRROR_PROBE_WARMUP_BYTES = 128 * 1024; // 跳过建连与初始突发字节后再启动净吞吐计时。
const MIRROR_PROBE_SAMPLE_MS = 1_500; // 单源热身后的净吞吐采样窗口。
const MIRROR_PROBE_CONNECT_TIMEOUT_MS = 4_000; // 覆盖跨海 302 冷建连，同时尽快淘汰黑洞源。
const MIRROR_PROBE_READ_TIMEOUT_MS = 3_000; // 单源读流上限，防止慢滴流拖长测速。
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 兼顾快源吞吐与弱网单块粒度的固定分块尺寸。
const CHUNK_CONCURRENCY = 4; // 独立 HTTP/1.1 连接并发数。
const MAX_WINDOW_CHUNKS = 6; // 内存滑动窗口硬上限（24 MB），防止慢队头导致缓冲膨胀。
const CHUNK_RETRY_LIMIT = 1; // 单块瞬时断流、超时或签名失效时回退原址重试一次。
const CHUNK_RETRY_DELAY_MS = 500; // 重试前短暂退避，避开瞬时限流或连接抖动窗口。
const STALL_TIMEOUT_MS = 15_000; // 建连与单块读流共用同一停滞超时。
const PROGRESS_INTERVAL_MS = 100; // 节流高频 chunk，避免刷爆进度回调。
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu; // HTTP 206 Content-Range 响应头格式。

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

  const failures: Array<{ url: string; error: unknown }> = []; // 按尝试顺序收集各镜像失败原因，供全败时汇总。
  next_mirror: for (const url of urls) {
    options.on_mirror?.(url);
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
        if (error instanceof DownloadChecksumError) {
          default_native_fs.unlink(temporary_path, { force: true });
          // 旧断点可能混入其它镜像的数据，当前镜像可从零再试一次。
          if (resumed) {
            resumed = false;
            continue;
          }
        }
        failures.push({ url, error });
        continue next_mirror;
      }
      options.signal?.throwIfAborted();
      default_native_fs.rename(temporary_path, options.target_path);
      return;
    }
  }
  if (failures.length === 1) throw failures[0]!.error;
  throw new AggregateError(
    failures.map((item) => item.error),
    format_download_failures(options.target_path, failures),
  );
}

/** 并行探查各镜像跳过建连与热身后的净下行速率并排序；小文件先完整送达时直接早停。 */
async function order_mirror_urls(
  urls: readonly string[],
  fetch_fn: MirrorFetch,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (urls.length === 1) return urls;
  const early_stop = new AbortController(); // 完整小文件先达时立即中止其余慢源或黑洞源。
  const settled = await Promise.allSettled(
    urls.map((url, index) => probe_mirror(url, index, fetch_fn, signal, early_stop)),
  );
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

/** 测量单个镜像跳过建连与前段热身后的净吞吐；小于探针上限的完整小文件先到即早停。 */
async function probe_mirror(
  url: string,
  index: number,
  fetch_fn: MirrorFetch,
  external_signal: AbortSignal | undefined,
  early_stop: AbortController,
): Promise<ProbeResult | null> {
  const probe_abort = new AbortController();
  const signals = [probe_abort.signal, early_stop.signal];
  if (external_signal !== undefined) signals.push(external_signal);
  const probe_signal = AbortSignal.any(signals);
  const connect_timer = setTimeout(
    () => probe_abort.abort(new Error("Mirror probe connect timed out.")),
    MIRROR_PROBE_CONNECT_TIMEOUT_MS,
  );

  let response: Response;
  try {
    response = await fetch_fn(url, {
      cache: "no-store",
      headers: { Range: `bytes=0-${MIRROR_PROBE_BYTES - 1}` },
      signal: probe_signal,
    });
  } catch {
    if (external_signal?.aborted) throw external_signal.reason;
    // 探针只负责排序，网络错误留待正式下载报告。
    return null;
  } finally {
    clearTimeout(connect_timer);
  }

  if (!response.ok || response.body === null) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }

  const probe_range =
    response.status === 206 ? parse_content_range(response.headers.get("content-range")) : null;
  // 仅确认响应覆盖完整文件（206 已到文件尾或 200 已知长度）时才允许小文件早停，防大文件断流或截短分片误判。
  const full_file_bytes =
    response.status === 206
      ? probe_range !== null &&
        probe_range.total !== null &&
        probe_range.end + 1 === probe_range.total
        ? probe_range.total
        : null
      : parse_content_length(response.headers.get("content-length"));
  const read_timer = setTimeout(
    () => probe_abort.abort(new Error("Mirror probe read timed out.")),
    MIRROR_PROBE_READ_TIMEOUT_MS,
  );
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
          // 跨过热身阈值后清零起算，避免已到达缓冲区的热身帧以零耗时虚增净速。
          measure_start = Date.now();
          measured_bytes = 0;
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
  } catch {
    if (external_signal?.aborted) throw external_signal.reason;
    // 读流超时、他源早停或中途断流时，保留已收到的部分样本参与排序。
  } finally {
    clearTimeout(read_timer);
    void reader.cancel().catch(() => undefined);
  }

  if (total_received === 0) return null;
  // 探针未读满上限即完整收尾说明整文件小于探针窗口，最先送达的源直接胜出并中止其它源。
  if (
    stream_done &&
    full_file_bytes !== null &&
    total_received >= full_file_bytes &&
    !early_stop.signal.aborted
  ) {
    early_stop.abort();
    return { url, index, bps: Number.POSITIVE_INFINITY };
  }
  const now = Date.now();
  const bps =
    measure_start !== null && measured_bytes > 0
      ? (measured_bytes * 1_000) / Math.max(1, now - measure_start)
      : (total_received * 1_000) / Math.max(1, now - body_start);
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
  let last_reported_bytes = committed_bytes; // 单块重试冲回在途字节时保持对外进度单调递增。
  let last_progress_at = 0;
  const emit_progress = (downloaded_bytes: number): void => {
    if (options.on_progress === undefined) return;
    const monotonic_bytes = Math.max(last_reported_bytes, downloaded_bytes);
    const now = Date.now();
    if (now - last_progress_at < PROGRESS_INTERVAL_MS) return;
    last_progress_at = now;
    last_reported_bytes = monotonic_bytes;
    report_progress(monotonic_bytes, plan.total_bytes, options.on_progress);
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
          signal: options.request_signal,
          on_bytes: (delta) => {
            in_flight_bytes += delta;
            if (delta > 0) options.emit_progress(committed_bytes + in_flight_bytes);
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

/** 拉取单个字节范围分块；单块独立计时，遇瞬时失败、超时或直链失效时回退原址重试一次。 */
async function fetch_range_chunk(options: {
  original_url: string;
  resolved_url: string;
  start: number;
  end: number;
  fetch_fn: MirrorFetch;
  signal: AbortSignal;
  on_bytes: (delta: number) => void;
}): Promise<Readonly<{ buffer: Uint8Array; resolved_url: string }>> {
  const expected_length = options.end - options.start + 1;
  const headers = { Range: `bytes=${options.start}-${options.end}` };
  let target_url = options.resolved_url;

  for (let retry = 0; ; retry += 1) {
    const chunk_abort = new AbortController();
    const chunk_signal = AbortSignal.any([options.signal, chunk_abort.signal]);
    let offset = 0;
    try {
      const response = await with_stall_timeout(chunk_abort, target_url, () =>
        options.fetch_fn(target_url, { cache: "no-store", headers, signal: chunk_signal }),
      );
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
      try {
        for (;;) {
          const step = await with_stall_timeout(chunk_abort, target_url, () => reader.read());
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
        return { buffer, resolved_url: response.url || target_url };
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (offset > 0) options.on_bytes(-offset); // 冲回失败分块的在途字节，保证进度账本守恒。
      const resolved_error = resolve_attempt_error(error, options.signal, chunk_abort.signal);
      if (options.signal.aborted || retry >= CHUNK_RETRY_LIMIT) throw resolved_error;
      await wait_delay(CHUNK_RETRY_DELAY_MS, options.signal);
      target_url = options.original_url; // 回退原址以刷新可能过期的签名直链。
    }
  }
}

/** 按尝试顺序汇总全部镜像的失败原因，避免末源错误掩盖首源真实故障。 */
function format_download_failures(
  target_path: string,
  failures: readonly { url: string; error: unknown }[],
): string {
  const details = failures
    .map(({ url, error }) => `- ${url}: ${error instanceof Error ? error.message : String(error)}`)
    .join("\n");
  return `Download failed for ${path.basename(target_path)} across ${failures.length} mirrors:\n${details}`;
}

/** 可取消的短退避等待；使用全局定时器以保持与测试假时钟一致。 */
function wait_delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const on_abort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", on_abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", on_abort, { once: true });
  });
}

/** 单步网络等待超时后中止对应控制器，交由调用方决定重试或换源。 */
async function with_stall_timeout<T>(
  controller: AbortController,
  url: string,
  task: () => Promise<T>,
): Promise<T> {
  const timer = setTimeout(
    () => controller.abort(new Error(`Download stalled for ${STALL_TIMEOUT_MS}ms: ${url}`)),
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
