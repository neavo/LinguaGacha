import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { download } from "./downloader";

const PROBE_RANGE = "bytes=0-4194303";
const ONE_MB = 1024 * 1024;

afterEach(() => {
  vi.useRealTimers();
});

/** 计算测试载荷的 SHA-256 十六进制摘要。 */
function sha256_of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 构造带自定义跳转后最终地址的 Response。 */
function response_with_url(body: BodyInit | null, init: ResponseInit, final_url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: final_url });
  return response;
}

/** 构造可按 AbortSignal 中止的挂起流，可选在启动时先写入首段数据。 */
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

/** 解析 Range 头并返回对应的 206 分片响应。 */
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

/** 构造带确定字节模式的大载荷。 */
function patterned_bytes(length: number): Uint8Array<ArrayBuffer> {
  const buffer = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i += 4096) {
    buffer[i] = (i / 4096) & 0xff;
    buffer[Math.min(length - 1, i + 1)] = ((i / 4096) >> 8) & 0xff;
  }
  return buffer;
}

it("净吞吐选源不受建连延迟偏置影响，慢建连但高带宽的镜像胜出", async () => {
  vi.useFakeTimers();
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-net-speed-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("fast-mirror-payload");
  const downloads: string[] = [];
  let probe_count = 0;
  const probes_started = Promise.withResolvers<void>();

  const pending = download({
    target_path: target,
    urls: ["https://cf", "https://gh"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (++probe_count === 2) probes_started.resolve();
        // CF 低 TTFB（100ms）低带宽 vs GH 高 TTFB（2000ms）高带宽。
        await new Promise((resolve) => setTimeout(resolve, url === "https://cf" ? 100 : 2_000));
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new Uint8Array(128 * 1024));
              await new Promise((resolve) =>
                setTimeout(resolve, url === "https://cf" ? 1_500 : 500),
              );
              controller.enqueue(new Uint8Array(url === "https://cf" ? 256 * 1024 : 2 * ONE_MB));
              controller.close();
            },
          }),
          { status: 206, headers: { "content-range": "bytes 0-4194303/200000000" } },
        );
      }
      downloads.push(url);
      return new Response(content, {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    },
  });
  await probes_started.promise;
  await vi.advanceTimersByTimeAsync(4_000);
  await pending;

  expect(downloads).toEqual(["https://gh"]);
  expect(fs.readFileSync(target)).toEqual(content);
});

it("读满 4 MB 且净速达标或命中 1 MB 以下小文件时提前胜出并取消慢探针", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-early-stop-"));

  // 1) 读满 4 MB 且净速 >= 4 MB/s 时早退，同时验证取消流与进度回调。
  const fast_target = path.join(temporary.path, "nested/model.bin");
  const content = Buffer.from("verified payload");
  const cancel = vi.fn();
  const progress = vi.fn();
  let slow_signal: AbortSignal | undefined;
  const downloads: string[] = [];

  await download({
    target_path: fast_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    on_progress: progress,
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (url === "https://a") {
          slow_signal = init?.signal ?? undefined;
          return new Response(abortable_stream(slow_signal), {
            status: 206,
            headers: { "content-range": "bytes 0-4194303/200000000" },
          });
        }
        return new Response(
          new ReadableStream(
            { pull: (body) => body.enqueue(new Uint8Array(512 * 1024)), cancel },
            { highWaterMark: 0 },
          ),
        );
      }
      downloads.push(url);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(content.subarray(0, 8));
            controller.enqueue(content.subarray(8));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-length": String(content.byteLength) } },
      );
    },
  });

  expect(slow_signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(downloads).toEqual(["https://b"]);
  expect(fs.readFileSync(fast_target)).toEqual(content);
  expect(progress).toHaveBeenCalledWith({
    downloaded_bytes: 8,
    total_bytes: content.byteLength,
    progress_percent: 50,
  });

  // 2) 响应总长 < 1 MB 的小文件直接早退，不等待慢源。
  const small_target = path.join(temporary.path, "dict.txt");
  const small_content = Buffer.from("small-dict");
  let small_slow_signal: AbortSignal | undefined;
  const small_downloads: string[] = [];
  await download({
    target_path: small_target,
    urls: ["https://slow", "https://fast"],
    sha256: sha256_of(small_content),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (url === "https://slow") {
          small_slow_signal = init?.signal ?? undefined;
          return await new Promise<Response>((_resolve, reject) => {
            small_slow_signal?.addEventListener("abort", () => reject(small_slow_signal?.reason), {
              once: true,
            });
          });
        }
        return slice_range(
          new Uint8Array(small_content),
          `bytes=0-${small_content.byteLength - 1}`,
        );
      }
      small_downloads.push(url);
      return slice_range(new Uint8Array(small_content), `bytes=0-${small_content.byteLength - 1}`);
    },
  });

  expect(small_slow_signal?.aborted).toBe(true);
  expect(small_downloads).toEqual(["https://fast"]);
  expect(fs.readFileSync(small_target)).toEqual(small_content);
});

it("探针到达 8 秒总时间帽时保留已收部分样本排序", async () => {
  vi.useFakeTimers();
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-probe-cap-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("partial-sample-wins");
  const downloads: string[] = [];
  let probe_count = 0;
  const probes_started = Promise.withResolvers<void>();

  const pending = download({
    target_path: target,
    urls: ["https://blackhole", "https://trickle"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get("range") === PROBE_RANGE) {
        if (++probe_count === 2) probes_started.resolve();
        if (url === "https://blackhole") {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return new Response(abortable_stream(init?.signal, new Uint8Array(32 * 1024)), {
          status: 206,
          headers: { "content-range": "bytes 0-4194303/200000000" },
        });
      }
      downloads.push(url);
      return new Response(content, {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    },
  });

  await probes_started.promise;
  await vi.advanceTimersByTimeAsync(8_100);
  await pending;

  expect(downloads).toEqual(["https://trickle"]);
  expect(fs.readFileSync(target)).toEqual(content);
});

it("探测失败后按原序尝试，首源断流后由次源通过 Range 206 续传完成", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-resume-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("0123456789abcdef");
  const seen: Array<{ url: string; range: string | null }> = [];

  await download({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      seen.push({ url, range });
      if (url === "https://a") {
        return new Response(content.subarray(0, 6), {
          status: 200,
          headers: { "content-length": String(content.byteLength) },
        });
      }
      return slice_range(new Uint8Array(content), range);
    },
  });

  expect(seen.map((item) => item.url)).toEqual(["https://a", "https://b"]);
  expect(seen[0]?.range).toMatch(/^bytes=0-\d+$/u);
  expect(seen[1]?.range).toMatch(/^bytes=6-\d+$/u);
  expect(fs.readFileSync(target)).toEqual(content);
});

it("大文件并发分块乱序完成时仍严格顺序落盘，无伴生文件且进度单调递增", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-chunked-"));
  const target = path.join(temporary.path, "archive.zip");
  const content = patterned_bytes(5 * ONE_MB + 123);
  const block2_ready = Promise.withResolvers<void>();
  const ranges: string[] = [];
  const progresses: number[] = [];

  await download({
    target_path: target,
    urls: ["https://cdn.example/archive.zip"],
    sha256: sha256_of(content),
    on_progress: (item) => progresses.push(item.downloaded_bytes),
    fetch: async (_url, init) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      ranges.push(range);
      const start = Number(range.match(/^bytes=(\d+)-/u)?.[1] ?? NaN);
      // 延后第 2 块，待第 3 块先返回后再放行，验证乱序并发仍按序落盘。
      if (ranges.length === 2) await block2_ready.promise;
      if (ranges.length === 3) block2_ready.resolve();
      expect(start).toBeGreaterThanOrEqual(0);
      return slice_range(content, range);
    },
  });

  expect(ranges.length).toBeGreaterThanOrEqual(3);
  expect(fs.readFileSync(target).equals(content)).toBe(true);
  expect(fs.readdirSync(temporary.path)).toEqual(["archive.zip"]);
  for (let i = 1; i < progresses.length; i += 1) {
    expect(progresses[i]!).toBeGreaterThanOrEqual(progresses[i - 1]!);
  }
});

it("分块下载复用 302 最终直链，遇 403 签名过期时回退原始地址刷新直链", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-redirect-refresh-"));
  const target = path.join(temporary.path, "release.zip");
  const content = patterned_bytes(5 * ONE_MB);
  const origin_url = "https://github.example/releases/download/v1/release.zip";
  const signed_v1 = "https://objects.example/signed-v1";
  const signed_v2 = "https://objects.example/signed-v2";
  const calls: string[] = [];
  let expired_once = false;

  await download({
    target_path: target,
    urls: [origin_url],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      calls.push(url);
      if (url === signed_v1 && !expired_once) {
        expired_once = true;
        return new Response(null, { status: 403 });
      }
      const next_url = url === origin_url ? (expired_once ? signed_v2 : signed_v1) : url;
      return slice_range(content, range, next_url);
    },
  });

  expect(calls).toContain(signed_v1);
  expect(calls.filter((url) => url === origin_url).length).toBeGreaterThanOrEqual(2);
  expect(fs.readFileSync(target).equals(content)).toBe(true);
});

it("并发分块中途失败时保留已顺序落盘的断点并由次源续传完成", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-chunk-failover-"));
  const target = path.join(temporary.path, "bundle.zip");
  const content = patterned_bytes(5 * ONE_MB);
  const mirror_b_starts: number[] = [];

  await download({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      const start = Number(range?.match(/^bytes=(\d+)-/u)?.[1] ?? NaN);
      if (url === "https://a") {
        return start === 0 ? slice_range(content, range) : new Response(null, { status: 502 });
      }
      mirror_b_starts.push(start);
      return slice_range(content, range);
    },
  });

  expect(mirror_b_starts[0]).toBeGreaterThan(0);
  expect(fs.readFileSync(target).equals(content)).toBe(true);
});

it("服务端忽略 Range 返回 200 时安全覆盖旧断点完成下载", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-200-overwrite-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("full content");
  fs.writeFileSync(`${target}.part`, "stale");

  await download({
    target_path: target,
    urls: ["https://a"],
    sha256: sha256_of(content),
    fetch: async (_url, init) => {
      expect(new Headers(init?.headers).get("range")).toMatch(/^bytes=5-\d+$/u);
      return new Response(content, {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    },
  });

  expect(fs.readFileSync(target)).toEqual(content);
});

it("旧断点续传摘要不符时清空断点并在当前源重试，从零不符则切源并清理残件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-checksum-"));
  const target = path.join(temporary.path, "model.bin");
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

  const fail_target = path.join(temporary.path, "fail.bin");
  const fail_attempts: string[] = [];
  await expect(
    download({
      target_path: fail_target,
      urls: ["https://a", "https://b"],
      sha256: sha256_of(valid),
      fetch: async (url, init) => {
        if (new Headers(init?.headers).get("range") === PROBE_RANGE)
          return new Response(null, { status: 503 });
        fail_attempts.push(url);
        return new Response("wrong", { status: 200, headers: { "content-length": "5" } });
      },
    }),
  ).rejects.toThrow(/checksum mismatch/i);

  expect(fail_attempts).toEqual(["https://a", "https://b"]);
  expect(fs.existsSync(`${fail_target}.part`)).toBe(false);
});

it("416 且本地断点已完整并匹配摘要时直接发布", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-416-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("already-complete");
  fs.writeFileSync(`${target}.part`, content);

  await download({
    target_path: target,
    urls: ["https://a"],
    sha256: sha256_of(content),
    fetch: async () =>
      new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${content.byteLength}` },
      }),
  });

  expect(fs.readFileSync(target)).toEqual(content);
  expect(fs.existsSync(`${target}.part`)).toBe(false);
});

it("取消探针与下载中途取消时原样抛出取消原因并保留断点文件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-abort-"));

  // 1) 取消探针，不触发下载。
  const probe_controller = new AbortController();
  const probe_reason = new Error("cancel probe");
  const probe_started = Promise.withResolvers<void>();
  const downloads = vi.fn();
  const probe_pending = download({
    target_path: path.join(temporary.path, "probe.bin"),
    urls: ["https://a", "https://b"],
    signal: probe_controller.signal,
    fetch: (_url, init) => {
      if (new Headers(init?.headers).get("range") !== PROBE_RANGE) {
        downloads();
        return Promise.resolve(new Response("unexpected"));
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        probe_started.resolve();
      });
    },
  });
  await probe_started.promise;
  probe_controller.abort(probe_reason);
  await expect(probe_pending).rejects.toBe(probe_reason);
  expect(downloads).not.toHaveBeenCalled();

  // 2) 下载中途取消，保留已落盘 `.part` 断点。
  const target = path.join(temporary.path, "model.bin");
  const controller = new AbortController();
  const reason = new Error("cancel download");
  const written = Promise.withResolvers<void>();
  const pending = download({
    target_path: target,
    urls: ["https://a"],
    signal: controller.signal,
    on_progress: () => written.resolve(),
    fetch: async (_url, init) =>
      new Response(abortable_stream(init?.signal, Buffer.from("partial")), {
        status: 200,
        headers: { "content-length": "100" },
      }),
  });
  await written.promise;
  controller.abort(reason);

  await expect(pending).rejects.toBe(reason);
  expect(fs.readFileSync(`${target}.part`, "utf8")).toBe("partial");
  expect(fs.existsSync(target)).toBe(false);
});

it("读流空闲超时后中断当前源并由备用源续传完成", async () => {
  vi.useFakeTimers();
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-idle-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("hello-world");
  const first_written = Promise.withResolvers<void>();

  const pending = download({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    on_progress: () => first_written.resolve(),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === PROBE_RANGE) return new Response(null, { status: 503 });
      if (url === "https://a") {
        return new Response(abortable_stream(init?.signal, content.subarray(0, 5)), {
          status: 200,
          headers: { "content-length": String(content.byteLength) },
        });
      }
      return slice_range(new Uint8Array(content), range);
    },
  });

  await first_written.promise;
  await vi.advanceTimersByTimeAsync(15_000);
  await pending;

  expect(fs.readFileSync(target)).toEqual(content);
});
