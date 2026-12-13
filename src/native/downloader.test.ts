import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { download } from "./downloader";

const PROBE_RANGE = "bytes=0-8388607"; // 8 MB 测速探针请求头。
const ONE_MB = 1024 * 1024; // 1 MiB 字节基数。

afterEach(() => vi.useRealTimers());

/** 计算字节序列或字符串的 SHA-256 十六进制摘要。 */
function sha256_of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 构造带自定义最终跳转地址（response.url）的模拟响应。 */
function response_with_url(body: BodyInit | null, init: ResponseInit, final_url: string): Response {
  const res = new Response(body, init);
  Object.defineProperty(res, "url", { value: final_url });
  return res;
}

/** 挂起直至信号中止，用于模拟黑洞源或等待外部取消。 */
function wait_for_abort(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_res, rej) =>
    signal?.addEventListener("abort", () => rej(signal.reason), { once: true }),
  );
}

/** 构造可响应取消信号的挂起可读流，可选先推入首包模拟半截写入。 */
function abortable_stream(
  signal?: AbortSignal | null,
  initial?: Uint8Array,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (initial !== undefined) controller.enqueue(initial);
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  });
}

/** 按请求 Range 切分内存缓冲并返回标准 206 响应。 */
function slice_range(
  content: Uint8Array<ArrayBuffer>,
  range_header: string | null,
  final_url?: string,
): Response {
  const match = range_header?.match(/^bytes=(\d+)-(\d+)$/u);
  if (!match) throw new Error(`Unexpected range: ${range_header}`);
  const start = Number(match[1]);
  const end = Math.min(content.byteLength - 1, Number(match[2]));
  const init: ResponseInit = {
    status: 206,
    headers: { "content-range": `bytes ${start}-${end}/${content.byteLength}` },
  };
  const slice = content.subarray(start, end + 1);
  return final_url === undefined
    ? new Response(slice, init)
    : response_with_url(slice, init, final_url);
}

/** 生成按 4 KB 页编码序号的可校验大样本，用于验证乱序分块顺序落盘。 */
function patterned_bytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i += 4096) {
    buf[i] = (i / 4096) & 0xff;
    buf[Math.min(length - 1, i + 1)] = ((i / 4096) >> 8) & 0xff;
  }
  return buf;
}

it("大文件净吞吐公平选源排除热身突发，小文件整包先达立刻早停中止黑洞源", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-probe-"));
  const content = Buffer.from("fast-mirror-payload");
  const downloads: string[] = [];
  const selected_mirrors: string[] = [];
  let blackhole_signal: AbortSignal | undefined;
  let started = 0;
  const all_started = Promise.withResolvers<void>();

  const pending = download({
    target_path: path.join(tmp.path, "nested/model.bin"),
    urls: ["https://blackhole", "https://cf", "https://gh"],
    sha256: sha256_of(content),
    on_mirror: (url) => selected_mirrors.push(url),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (++started === 3) all_started.resolve();
        if (url === "https://blackhole") {
          blackhole_signal = init?.signal ?? undefined;
          return await wait_for_abort(blackhole_signal);
        }
        await new Promise((r) => setTimeout(r, url === "https://cf" ? 100 : 2_000));
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new Uint8Array(url === "https://cf" ? 4 * ONE_MB : 128 * 1024));
              await new Promise((r) => setTimeout(r, url === "https://cf" ? 800 : 500));
              controller.enqueue(new Uint8Array(url === "https://cf" ? 4 * ONE_MB : 8 * ONE_MB));
              controller.close();
            },
          }),
          { status: 206, headers: { "content-range": "bytes 0-8388607/200000000" } },
        );
      }
      downloads.push(url);
      return new Response(content, {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    },
  });

  await all_started.promise;
  await vi.advanceTimersByTimeAsync(4_100);
  await pending;

  expect(blackhole_signal?.aborted).toBe(true);
  expect(selected_mirrors).toEqual(["https://gh"]);
  expect(downloads).toEqual(["https://gh"]);
  expect(fs.readFileSync(path.join(tmp.path, "nested/model.bin"))).toEqual(content);

  // 小文件整包小于探针上限时，最先完整送达的源立刻早停中止黑洞源，不再干等 4 秒连接超时。
  const small_target = path.join(tmp.path, "small.txt");
  const small_downloads: string[] = [];
  let small_blackhole_signal: AbortSignal | undefined;
  const small_started = Promise.withResolvers<void>();
  let small_count = 0;
  const small_pending = download({
    target_path: small_target,
    urls: ["https://blackhole", "https://fast-small"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (++small_count === 2) small_started.resolve();
        if (url === "https://blackhole") {
          small_blackhole_signal = init?.signal ?? undefined;
          return await wait_for_abort(small_blackhole_signal);
        }
        await new Promise((r) => setTimeout(r, 80));
        return new Response(content, {
          status: 206,
          headers: {
            "content-length": String(content.byteLength),
            "content-range": `bytes 0-${content.byteLength - 1}/${content.byteLength}`,
          },
        });
      }
      small_downloads.push(url);
      return new Response(content, {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    },
  });

  await small_started.promise;
  await vi.advanceTimersByTimeAsync(100);
  await small_pending;

  expect(small_blackhole_signal?.aborted).toBe(true);
  expect(small_downloads).toEqual(["https://fast-small"]);
  expect(fs.readFileSync(small_target)).toEqual(content);
});

it("大文件并发分块乱序落盘并复用 302 直链（403 刷新），单块停滞原址重试不误切备源", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-chunked-"));
  const content = patterned_bytes(9 * ONE_MB + 123);

  // 1) 乱序并发顺序落盘 + 复用 302 直链遇 403 退避后回退原址刷新。
  const t1 = path.join(tmp.path, "release.zip");
  const origin = "https://github.example/v1/release.zip";
  const signed_v1 = "https://objects.example/v1";
  const signed_v2 = "https://objects.example/v2";
  const calls: string[] = [];
  const block2_ready = Promise.withResolvers<void>();
  const expired_hit = Promise.withResolvers<void>();
  let expired_once = false;
  const p_refresh = download({
    target_path: t1,
    urls: [origin],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      calls.push(url);
      if (url === signed_v1 && !expired_once) {
        expired_once = true;
        expired_hit.resolve();
        return new Response(null, { status: 403 });
      }
      if (range?.startsWith(`bytes=${4 * ONE_MB}-`)) await block2_ready.promise;
      if (range?.startsWith(`bytes=${8 * ONE_MB}-`)) block2_ready.resolve();
      const next_url = url === origin ? (expired_once ? signed_v2 : signed_v1) : url;
      return slice_range(content, range, next_url);
    },
  });
  await expired_hit.promise;
  await vi.advanceTimersByTimeAsync(600);
  await p_refresh;
  expect(calls).toContain(signed_v1);
  expect(calls.filter((u) => u === origin).length).toBeGreaterThanOrEqual(2);
  expect(fs.readFileSync(t1).equals(content)).toBe(true);
  expect(fs.readdirSync(tmp.path)).toEqual(["release.zip"]);

  // 2) 单块停滞超时退避后回退原址重试一次，不误切备用源且进度单调。
  const t2 = path.join(tmp.path, "retry.zip");
  const progresses: number[] = [];
  const stall_started = Promise.withResolvers<void>();
  let stalled_once = false;
  let mirror_b_called = false;
  const pending = download({
    target_path: t2,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    on_progress: (p) => progresses.push(p.downloaded_bytes),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      if (url === "https://b") {
        mirror_b_called = true;
        return slice_range(content, range);
      }
      if (range?.startsWith(`bytes=${4 * ONE_MB}-`) && !stalled_once) {
        stalled_once = true;
        stall_started.resolve();
        return new Response(
          abortable_stream(init?.signal, content.subarray(4 * ONE_MB, 4 * ONE_MB + 64 * 1024)),
          {
            status: 206,
            headers: {
              "content-range": `bytes ${4 * ONE_MB}-${8 * ONE_MB - 1}/${content.byteLength}`,
            },
          },
        );
      }
      return slice_range(content, range);
    },
  });
  await stall_started.promise;
  await vi.advanceTimersByTimeAsync(15_600);
  await pending;

  expect(mirror_b_called).toBe(false);
  expect(fs.readFileSync(t2).equals(content)).toBe(true);
  for (let i = 1; i < progresses.length; i += 1) {
    expect(progresses[i]!).toBeGreaterThanOrEqual(progresses[i - 1]!);
  }
});

it("首源断流、空闲超时或分块失败时保留已落盘断点并由次源 Range 206 续传完成", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-failover-"));

  // 1) 单流空闲超时切源续传。
  const small = Buffer.from("0123456789abcdef");
  const small_target = path.join(tmp.path, "small.bin");
  const first_written = Promise.withResolvers<void>();
  const ranges_b: Array<string | null> = [];
  const p1 = download({
    target_path: small_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(small),
    on_progress: () => first_written.resolve(),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      if (url === "https://a") {
        return new Response(abortable_stream(init?.signal, small.subarray(0, 6)), {
          status: 200,
          headers: { "content-length": String(small.byteLength) },
        });
      }
      ranges_b.push(range);
      return slice_range(new Uint8Array(small), range);
    },
  });
  await first_written.promise;
  await vi.advanceTimersByTimeAsync(15_000);
  await p1;
  expect(ranges_b[0]).toMatch(/^bytes=6-\d+$/u);
  expect(fs.readFileSync(small_target)).toEqual(small);

  // 2) 并发分块中途失败时保留断点，由次源从非零偏移续传。
  const large = patterned_bytes(9 * ONE_MB);
  const large_target = path.join(tmp.path, "large.zip");
  const mirror_b_starts: number[] = [];
  const chunk_failed = Promise.withResolvers<void>();
  const p2 = download({
    target_path: large_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(large),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      const start = Number(range?.match(/^bytes=(\d+)-/u)?.[1] ?? NaN);
      if (url === "https://a") {
        if (start === 0) return slice_range(large, range);
        chunk_failed.resolve();
        return new Response(null, { status: 502 });
      }
      mirror_b_starts.push(start);
      return slice_range(large, range);
    },
  });
  await chunk_failed.promise;
  await vi.advanceTimersByTimeAsync(600);
  await p2;
  expect(mirror_b_starts[0]).toBeGreaterThan(0);
  expect(fs.readFileSync(large_target).equals(large)).toBe(true);
});

it("200 覆盖旧断点，416 且本地断点已完整并匹配摘要时直接发布", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-resume-edge-"));

  const t1 = path.join(tmp.path, "overwrite.bin");
  const c1 = Buffer.from("full content");
  fs.writeFileSync(`${t1}.part`, "stale");
  await download({
    target_path: t1,
    urls: ["https://a"],
    sha256: sha256_of(c1),
    fetch: async (_url, init) => {
      expect(new Headers(init?.headers).get("range")).toMatch(/^bytes=5-\d+$/u);
      return new Response(c1, {
        status: 200,
        headers: { "content-length": String(c1.byteLength) },
      });
    },
  });
  expect(fs.readFileSync(t1)).toEqual(c1);

  const t2 = path.join(tmp.path, "complete.bin");
  const c2 = Buffer.from("already-complete");
  fs.writeFileSync(`${t2}.part`, c2);
  await download({
    target_path: t2,
    urls: ["https://a"],
    sha256: sha256_of(c2),
    fetch: async () =>
      new Response(null, { status: 416, headers: { "content-range": `bytes */${c2.byteLength}` } }),
  });
  expect(fs.readFileSync(t2)).toEqual(c2);
  expect(fs.existsSync(`${t2}.part`)).toBe(false);
});

it("旧断点摘要不符清空当前源重试，从零不符切源并清理残件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-checksum-"));
  const target = path.join(tmp.path, "model.bin");
  const valid = Buffer.from("valid-content");
  fs.writeFileSync(`${target}.part`, "corrupt");
  const ranges: Array<string | null> = [];

  await download({
    target_path: target,
    urls: ["https://a"],
    sha256: sha256_of(valid),
    fetch: async (_url, init) => {
      const range = new Headers(init?.headers).get("range");
      ranges.push(range);
      if (range?.startsWith("bytes=7-")) return slice_range(new Uint8Array(valid), range);
      return new Response(valid, {
        status: 200,
        headers: { "content-length": String(valid.byteLength) },
      });
    },
  });
  expect(ranges[0]).toMatch(/^bytes=7-\d+$/u);
  expect(ranges[1]).toMatch(/^bytes=0-\d+$/u);
  expect(fs.readFileSync(target)).toEqual(valid);

  const fail_target = path.join(tmp.path, "fail.bin");
  const attempts: string[] = [];
  const notified: string[] = [];
  const error = await download({
    target_path: fail_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(valid),
    on_mirror: (url) => notified.push(url),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE)
        return new Response(null, { status: 503 });
      attempts.push(url);
      return new Response("wrong", { status: 200, headers: { "content-length": "5" } });
    },
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).message).toContain("https://a");
  expect((error as AggregateError).message).toContain("https://b");
  expect((error as AggregateError).message).toMatch(/checksum mismatch/i);
  expect(notified).toEqual(["https://a", "https://b"]);
  expect(attempts).toEqual(["https://a", "https://b"]);
  expect(fs.existsSync(`${fail_target}.part`)).toBe(false);
});

it("取消探针与下载中途取消均原样抛因并保留断点文件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-abort-"));

  const probe_ctrl = new AbortController();
  const probe_reason = new Error("cancel probe");
  const probe_started = Promise.withResolvers<void>();
  const downloads = vi.fn();
  const probe_p = download({
    target_path: path.join(tmp.path, "probe.bin"),
    urls: ["https://a", "https://b"],
    signal: probe_ctrl.signal,
    fetch: (_url, init) => {
      if (new Headers(init?.headers).get("range") !== PROBE_RANGE) {
        downloads();
        return Promise.resolve(new Response("unexpected"));
      }
      probe_started.resolve();
      return wait_for_abort(init?.signal);
    },
  });
  await probe_started.promise;
  probe_ctrl.abort(probe_reason);
  await expect(probe_p).rejects.toBe(probe_reason);
  expect(downloads).not.toHaveBeenCalled();

  const target = path.join(tmp.path, "model.bin");
  const ctrl = new AbortController();
  const reason = new Error("cancel download");
  const written = Promise.withResolvers<void>();
  const pending = download({
    target_path: target,
    urls: ["https://a"],
    signal: ctrl.signal,
    on_progress: () => written.resolve(),
    fetch: async (_url, init) =>
      new Response(abortable_stream(init?.signal, Buffer.from("partial")), {
        status: 200,
        headers: { "content-length": "100" },
      }),
  });
  await written.promise;
  ctrl.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(fs.readFileSync(`${target}.part`, "utf8")).toBe("partial");
  expect(fs.existsSync(target)).toBe(false);
});
