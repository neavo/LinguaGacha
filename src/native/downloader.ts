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
  on_mirror?: (url: string) => void; // 每次开始尝试或切换镜像源时通知，用于记录实际选源与切源。
  on_progress?: (progress: DownloadProgress) => void;
}>;

type ContentRange = Readonly<{ start: number; end: number; total: number }>;
type ChunkResult = Readonly<{ buffer: Uint8Array; resolved_url: string; bps: number }>;

type Mirror = {
  url: string;
  resolved_url: string;
  completed: number;
  bps: number; // 最近一块的净速，第二块完成后首块突发不再影响选源。
};

// 首请求只把待写入的流交给下载循环。探路读完后，分块仍从原断点开始。
type Start = { mirror: Mirror; controller: AbortController } & (
  | { kind: "unsatisfied"; content_range: string | null } // `416` 仍需核对断点长度或摘要。
  | { kind: "full"; body: ReadableStream<Uint8Array>; total: number | null }
  | { kind: "range"; body: ReadableStream<Uint8Array> | null; total: number; end: number } // `null` 表示探路已完成。
);

type Round = {
  primary: Mirror; // 切源即时更新，后续断流和摘要失败都归到当前源。
  mixed: boolean;
};

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 兼顾快源吞吐与弱网单块粒度的固定分块尺寸。
const CHUNK_CONCURRENCY = 4; // 独立 HTTP/1.1 连接并发数。
const MAX_WINDOW_CHUNKS = 6; // 内存滑动窗口硬上限（24 MB），防止慢队头导致缓冲膨胀。
const TRIAL_CHUNKS_PER_MIRROR = 2; // 备源试跑拉取的真实分块数：第 1 块越过慢启动与首包突发，第 2 块定胜负。
const TRIAL_MIN_BUDGET_MS = 2_500; // 备源单块请求保底宽限，避免快领跑源把慢启动备源过早中止。
const TRIAL_SPEED_RATIO_TOLERANCE = 2.5; // 备源单块请求超时相对领跑源单块耗时的容忍倍数。
const CHUNK_RETRY_LIMIT = 1; // 单块瞬时断流、超时或签名失效时回退原址重试一次。
const CHUNK_RETRY_DELAY_MS = 500; // 重试前短暂退避，避开瞬时限流或连接抖动窗口。
const STALL_TIMEOUT_MS = 15_000; // 建连、探路与单块读流共用同一停滞超时。
const PROGRESS_INTERVAL_MS = 100; // 节流高频 chunk，避免刷爆进度回调。
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/iu; // 只接受总长已知的字节区间。
const STOP_PROBE = Symbol("stop-probe"); // 主动停止的镜像仍可用于回退。

/** 下载完成但摘要校验不符，需要清理断点并按需重下。 */
class DownloadChecksumError extends Error {}

/** 多源只在首轮并行选源。失败后逐源续传，所有路径共用校验和原子发布。 */
export async function download(options: DownloadOptions): Promise<void> {
  if (!options.urls.length) throw new Error("Download requires at least one URL.");
  options.signal?.throwIfAborted();
  const directory = path.dirname(options.target_path);
  const temporary_path = path.join(
    directory,
    options.temporary_name ?? `${path.basename(options.target_path)}.part`,
  );
  await default_native_fs.make_dir_async(directory);

  const failures = new Map<string, unknown>();
  const expected = options.sha256?.toLowerCase();
  const report = create_progress_emitter(options.on_progress);
  let urls = options.urls;
  while (urls.length) {
    options.signal?.throwIfAborted();
    const offset = read_existing_size(temporary_path);
    const controllers = urls.map(() => new AbortController());
    const starts = urls.map((url, index) => {
      const controller = controllers[index]!;
      return start_mirror(options, url, offset, urls.length > 1, controller).catch(
        (error: unknown) => {
          if (controller.signal.reason !== STOP_PROBE) failures.set(url, error);
          throw error;
        },
      );
    });

    let round: Round | undefined;
    try {
      const first = await Promise.any(starts);
      options.signal?.throwIfAborted();
      round = { primary: first.mirror, mixed: false };
      options.on_mirror?.(first.mirror.url);
      const compete =
        first.kind === "range" && first.body === null && first.total - offset > CHUNK_SIZE_BYTES;
      if (!compete) {
        for (const controller of controllers) {
          if (controller !== first.controller) controller.abort(STOP_PROBE);
        }
      }
      await write_download(
        options,
        temporary_path,
        offset,
        first,
        round,
        compete ? starts : [],
        report,
      );
      await verify_checksum(temporary_path, options.target_path, round.primary.url, expected);
    } catch (error) {
      options.signal?.throwIfAborted();
      let retry: string | undefined;
      if (round) {
        const url = round.primary.url;
        if (error instanceof DownloadChecksumError) {
          default_native_fs.unlink(temporary_path, { force: true });
          if (offset > 0 || round.mixed) retry = url; // 旧断点或混源数据无法归责，允许当前源独立重下。
        }
        if (!retry) failures.set(url, error);
      }
      const next = retry ?? options.urls.find((candidate) => !failures.has(candidate));
      urls = next === undefined ? [] : [next];
      continue;
    } finally {
      for (const controller of controllers) controller.abort(STOP_PROBE);
    }
    await default_native_fs.rename_async(temporary_path, options.target_path, {
      signal: options.signal,
    });
    return;
  }

  if (failures.size === 1) throw failures.values().next().value;
  const details = Array.from(
    failures,
    ([url, error]) => `- ${url}: ${error instanceof Error ? error.message : String(error)}`,
  );
  throw new AggregateError(
    failures.values(),
    `Download failed for ${path.basename(options.target_path)} across ${failures.size} mirrors:\n${details.join("\n")}`,
  );
}

/** 单源直接取首块，多源只读一字节以取得总长和签名直链，保留连接供真实分块复用。 */
async function start_mirror(
  options: DownloadOptions,
  url: string,
  offset: number,
  probe: boolean,
  controller: AbortController,
): Promise<Start> {
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const end = probe ? offset : offset + CHUNK_SIZE_BYTES - 1;
  const response = await with_stall_timeout(controller, url, () =>
    (options.fetch ?? globalThis.fetch)(url, {
      cache: "no-store",
      headers: { Range: `bytes=${offset}-${end}` },
      signal,
    }),
  );
  const mirror = { url, resolved_url: response.url || url, completed: 0, bps: 0 };
  if (response.status === 416 && offset > 0) {
    void response.body?.cancel().catch(() => undefined);
    return {
      kind: "unsatisfied",
      mirror,
      controller,
      content_range: response.headers.get("content-range"),
    };
  }
  if (response.status !== 200 && response.status !== 206) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  }
  if (!response.body) throw new Error(`Empty response body: ${url}`);
  if (!is_partial_response(response)) {
    const total = parse_content_length(response.headers.get("content-length"));
    return { kind: "full", mirror, controller, body: response.body, total };
  }

  const range = parse_content_range(response.headers.get("content-range"));
  if (!range || range.start !== offset || (probe && range.end !== offset)) {
    void response.body.cancel().catch(() => undefined);
    throw new Error(`Unexpected Content-Range for offset ${offset}: ${url}`);
  }
  if (probe) await with_stall_timeout(controller, url, () => response.arrayBuffer());
  return {
    kind: "range",
    mirror,
    controller,
    body: probe ? null : response.body,
    total: range.total,
    end: range.end,
  };
}

/** 先写入首请求留下的响应体，再按文件总长补齐剩余分块。 */
async function write_download(
  options: DownloadOptions,
  temporary_path: string,
  offset: number,
  first: Start,
  round: Round,
  backups: Promise<Start>[],
  report: ReturnType<typeof create_progress_emitter>,
): Promise<void> {
  if (first.kind === "unsatisfied") {
    validate_416_completion({
      url: first.mirror.url,
      existing_size: offset,
      content_range: first.content_range,
      temporary_path,
      has_checksum: options.sha256 !== undefined,
    });
    return;
  }
  const { total } = first;
  const emit_progress = (bytes: number): void => report(bytes, total);
  let start = first.kind === "full" ? 0 : offset; // 整包覆盖旧断点，分段从已校验的偏移追加。
  const handle = await default_native_fs.open_file(temporary_path, start > 0 ? "a" : "w");
  try {
    if (first.body) {
      start = await stream_response_to_handle({
        url: first.mirror.url,
        body: first.body,
        handle,
        attempt: first.controller,
        external_signal: options.signal,
        initial_bytes: start,
        expected_body_bytes: first.kind === "full" ? total : first.end - start + 1,
        emit_progress,
      });
    }
    if (first.kind === "range" && start < first.total) {
      await download_chunked_range(
        options,
        round,
        backups,
        handle,
        start,
        first.total,
        emit_progress,
      );
    }
  } finally {
    await handle.close();
  }
}

/**
 * 调度和写盘只由主循环推进。请求完成后唤醒主循环，乱序返回的块留在窗口内等待前序块。
 * 每个备源串行试跑，试跑失败或切源取消的区间交还主源。
 */
async function download_chunked_range(
  options: DownloadOptions,
  round: Round,
  starts: Promise<Start>[],
  handle: NativeFileHandle,
  offset: number,
  total: number,
  emit_progress: (bytes: number) => void,
): Promise<void> {
  const count = Math.ceil((total - offset) / CHUNK_SIZE_BYTES);
  const ready = new Map<number, Uint8Array>(); // 乱序到达、等待写盘的分块。
  const pending: number[] = []; // 被取消或试跑失败、需要重新分配的区间。
  const trials = new Set<Mirror>(); // 仅接纳与主源总长一致的分段镜像。
  const busy = new Set<Mirror>(); // 每个备源同时只取一块。
  const active = new Set<Promise<void>>();
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const leader = round.primary;
  const measured = Promise.withResolvers<void>(); // 主源首块完成后，已在途的试跑也要受限。
  let changed = Promise.withResolvers<void>(); // 探路或分块结束时唤醒唯一的调度循环。
  let primary_requests = new AbortController(); // 切源只取消旧主源请求，保留已完成的块。
  let running = 0;
  let probing = starts.length;
  let next = 0;
  let commit = 0;
  let received = offset; // 包含在途字节，重试前扣回失败分块已读部分。
  let first_body_at: number | undefined;
  let leader_bytes = 0;

  // 迟到的镜像只参与尚未分配的区间，下载完成无需等待探路超时。
  for (const start of starts) {
    void start
      .then(
        (candidate) => {
          if (candidate.mirror === leader) return;
          if (candidate.kind === "full") {
            candidate.controller.abort(STOP_PROBE); // 备源忽略 Range 时立即停止整包传输。
          } else if (candidate.kind === "range" && candidate.total === total) {
            trials.add(candidate.mirror);
          }
        },
        () => {
          /* 首请求失败已由下载入口记录。 */
        },
      )
      .finally(() => {
        probing--;
        changed.resolve();
      });
  }

  /** 一个请求独占一个区间。主源可刷新签名重试，试跑遇错直接退场。 */
  const request = async (index: number, mirror: Mirror, trial: boolean): Promise<void> => {
    const start = offset + index * CHUNK_SIZE_BYTES;
    const end = Math.min(total - 1, start + CHUNK_SIZE_BYTES - 1);
    const controller = trial ? new AbortController() : primary_requests;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    let done = false;
    if (trial) {
      // 预算覆盖等待响应头的时间，避免备源已探通却在真实请求时卡住队头。
      void measured.promise.then(() => {
        if (done) return;
        const budget = Math.max(
          TRIAL_MIN_BUDGET_MS,
          ((CHUNK_SIZE_BYTES * 1000) / leader.bps) * TRIAL_SPEED_RATIO_TOLERANCE,
        );
        timer = setTimeout(() => controller.abort(), Math.max(0, budget - (Date.now() - started)));
      });
    }
    try {
      const result = await fetch_range_chunk({
        original_url: mirror.url,
        resolved_url: mirror.resolved_url,
        start,
        end,
        total,
        fetch_fn: options.fetch ?? globalThis.fetch,
        signal: AbortSignal.any([signal, controller.signal]),
        retry_limit: trial ? 0 : CHUNK_RETRY_LIMIT,
        on_bytes: (delta) => {
          received += delta;
          if (mirror === leader) {
            first_body_at ??= Date.now();
            leader_bytes += delta;
          }
          if (delta > 0) emit_progress(received);
        },
      });
      mirror.resolved_url = result.resolved_url;
      mirror.completed++;
      mirror.bps = result.bps;
      if (mirror === leader && mirror.completed === 1) measured.resolve();
      if (trial) round.mixed = true;
      ready.set(index, result.buffer);
    } catch (error) {
      if (trial || controller.signal.aborted) {
        if (trial) trials.delete(mirror);
        pending.push(index);
      } else stop.abort(error);
    } finally {
      done = true;
      clearTimeout(timer);
      if (trial) busy.delete(mirror);
      else running--;
    }
  };

  /** 窗口以落盘位置为准，重派区间优先于新块。 */
  const dispatch = (mirror: Mirror, trial: boolean): void => {
    const index = pending.shift() ?? next++;
    if (!trial) running++;
    const task = request(index, mirror, trial).finally(() => {
      active.delete(task);
      changed.resolve();
    });
    active.add(task);
  };

  // 尚未落盘的块占用窗口，重派不会额外占用名额。
  const available = (): boolean =>
    pending.length > 0 || (next < count && next - commit < MAX_WINDOW_CHUNKS);
  let decided = starts.length === 0;
  try {
    // 主源先取队头，同批就绪的备源可在其余并发请求发出前领取试跑块。
    signal.throwIfAborted();
    dispatch(leader, false);
    if (starts.length) await Promise.resolve();
    while (commit < count) {
      signal.throwIfAborted();
      const buffer = ready.get(commit);
      if (buffer) {
        await write_all(handle, buffer);
        ready.delete(commit++);
        continue;
      }

      for (const mirror of trials) {
        if (decided || !available()) break;
        if (!busy.has(mirror) && mirror.completed < TRIAL_CHUNKS_PER_MIRROR) {
          busy.add(mirror);
          dispatch(mirror, true);
        }
      }
      // 所有试跑结束后只决策一次。主源首块可能是缓存突发，需结合仍在传输的字节判断。
      if (
        !decided &&
        probing === 0 &&
        busy.size === 0 &&
        ((next === count && !pending.length) ||
          Array.from(trials).every((mirror) => mirror.completed >= TRIAL_CHUNKS_PER_MIRROR))
      ) {
        decided = true;
        let best = leader;
        let speed = leader.bps;
        if (leader.completed < TRIAL_CHUNKS_PER_MIRROR && first_body_at !== undefined) {
          const live = (leader_bytes * 1000) / Math.max(1, Date.now() - first_body_at);
          speed = leader.completed ? Math.min(speed, live) : live;
        }
        for (const mirror of trials) {
          if (mirror.bps > speed) {
            best = mirror;
            speed = mirror.bps;
          }
        }
        if (best !== leader) {
          round.primary = best;
          options.on_mirror?.(best.url);
          primary_requests.abort();
          primary_requests = new AbortController();
        }
      }
      while (running < CHUNK_CONCURRENCY && available()) dispatch(round.primary, false);
      await changed.promise;
      changed = Promise.withResolvers<void>();
    }
  } finally {
    stop.abort();
    await Promise.all(active);
  }
}

/** 将单个 HTTP 响应体按停滞超时保护流式写入文件句柄，返回最新累计写入字节数。 */
async function stream_response_to_handle(options: {
  url: string;
  body: ReadableStream<Uint8Array>;
  handle: NativeFileHandle;
  attempt: AbortController;
  external_signal: AbortSignal | undefined;
  initial_bytes: number;
  expected_body_bytes: number | null;
  emit_progress: (downloaded_bytes: number) => void;
}): Promise<number> {
  const reader = options.body.getReader();
  let committed_bytes = options.initial_bytes;
  let received_body_bytes = 0;
  try {
    for (;;) {
      const step = await with_stall_timeout(options.attempt, options.url, () => reader.read());
      if (step.done) break;
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      await write_all(options.handle, chunk);
      committed_bytes += chunk.byteLength;
      received_body_bytes += chunk.byteLength;
      options.emit_progress(committed_bytes);
    }
    if (
      options.expected_body_bytes !== null &&
      received_body_bytes !== options.expected_body_bytes
    ) {
      throw new Error(
        `Unexpected download length (${received_body_bytes}/${options.expected_body_bytes} bytes): ${options.url}`,
      );
    }
    return committed_bytes;
  } catch (error) {
    throw resolve_attempt_error(error, options.external_signal, options.attempt.signal);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** 拉取单个字节范围分块并返回纯传输速率；遇瞬时失败、超时或直链失效时按限额回退原址重试。 */
async function fetch_range_chunk(options: {
  original_url: string;
  resolved_url: string;
  start: number;
  end: number;
  fetch_fn: MirrorFetch;
  signal: AbortSignal;
  total: number;
  retry_limit: number;
  on_bytes: (delta: number) => void;
}): Promise<ChunkResult> {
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
      const range = is_partial_response(response)
        ? parse_content_range(response.headers.get("content-range"))
        : null;
      if (
        response.body === null ||
        range === null ||
        range.start !== options.start ||
        range.end !== options.end ||
        range.total !== options.total
      ) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(`Chunk download failed (HTTP ${response.status}): ${target_url}`);
      }

      const buffer = new Uint8Array(expected_length);
      const reader = response.body.getReader();
      const body_start = Date.now();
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
        const bps = (expected_length * 1_000) / Math.max(1, Date.now() - body_start);
        return { buffer, resolved_url: response.url || target_url, bps };
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (offset > 0) options.on_bytes(-offset); // 冲回失败分块的在途字节，保证进度账本守恒。
      const resolved_error = resolve_attempt_error(error, options.signal, chunk_abort.signal);
      if (options.signal.aborted || retry >= options.retry_limit) throw resolved_error;
      await wait_delay(CHUNK_RETRY_DELAY_MS, options.signal);
      target_url = options.original_url; // 回退原址以刷新可能过期的签名直链。
    }
  }
}

/** 创建带单调递增与时间节流保护的进度上报器。 */
function create_progress_emitter(
  on_progress: ((progress: DownloadProgress) => void) | undefined,
): (downloaded_bytes: number, total_bytes: number | null) => void {
  if (on_progress === undefined) return () => undefined;
  let last_reported_bytes = 0; // 单块重试或切源冲回在途字节时保持对外进度单调递增。
  let last_progress_at = 0;
  return (downloaded_bytes, total_bytes): void => {
    if (downloaded_bytes < last_reported_bytes) return;
    const now = Date.now();
    if (now - last_progress_at < PROGRESS_INTERVAL_MS) return;
    last_progress_at = now;
    last_reported_bytes = downloaded_bytes;
    on_progress({
      downloaded_bytes,
      total_bytes,
      progress_percent:
        total_bytes === null
          ? 0
          : Math.min(99.99, Math.max(0, (downloaded_bytes / total_bytes) * 100)),
    });
  };
}

/** 校验落盘断点摘要；未要求摘要时直接放行。 */
async function verify_checksum(
  temporary_path: string,
  target_path: string,
  url: string,
  expected_sha256: string | undefined,
): Promise<void> {
  if (expected_sha256 === undefined) return;
  const actual_sha256 = await compute_file_sha256(temporary_path);
  if (actual_sha256 !== expected_sha256) {
    throw new DownloadChecksumError(`Checksum mismatch for ${path.basename(target_path)}: ${url}`);
  }
}

/** 断点长度已达或超过远端大小时交由外层摘要校验裁决；无摘要时仅精确匹配总长才视为完成。 */
function validate_416_completion(options: {
  url: string;
  existing_size: number;
  content_range: string | null;
  temporary_path: string;
  has_checksum: boolean;
}): void {
  if (options.has_checksum) return;
  if (options.content_range?.trim().toLowerCase() === `bytes */${options.existing_size}`) return;
  default_native_fs.unlink(options.temporary_path, { force: true });
  throw new Error(`Unsatisfiable range (416): ${options.url}`);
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

/**
 * ModelScope 会用 `200` 返回分段。只要带有 `Content-Range`，就和 `206` 一样校验区间。
 * 即使区间无效，也不能把探路字节当作整包发布。
 */
function is_partial_response(response: Response): boolean {
  return (
    response.status === 206 || (response.status === 200 && response.headers.has("content-range"))
  );
}

/** 分块必须能确定文件末尾，否则无摘要下载可能将首块当成完整文件发布。 */
function parse_content_range(header: string | null): ContentRange | null {
  if (header === null) return null;
  const match = header.match(CONTENT_RANGE);
  if (match === null) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  const total = parse_content_length(match[3] ?? null);
  return total !== null && end < total ? { start, end, total } : null;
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
