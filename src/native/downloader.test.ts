import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { download } from "./downloader";

const ONE_MB = 1024 * 1024; // 1 MiB 字节基数。
const FOUR_MB = 4 * ONE_MB; // 默认 4 MiB 分块尺寸。
const real_set_timeout = globalThis.setTimeout; // 假时钟开启前捕获真实调度钩子，供大文件磁盘 I/O 收尾。

afterEach(() => vi.useRealTimers());

/** 计算字节序列或字符串的 SHA-256 十六进制摘要。 */
function sha256_of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 挂起直至信号中止，用于模拟黑洞源或等待外部取消。 */
function wait_for_abort(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_res, rej) => {
    if (signal?.aborted) {
      rej(signal.reason);
      return;
    }
    signal?.addEventListener("abort", () => rej(signal.reason), { once: true });
  });
}

/** 可中断延迟等待，假时钟下精确模拟建连与分块传输耗时。 */
function delay_abortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const on_abort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", on_abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", on_abort, { once: true });
  });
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

/** 模拟镜像按请求切片，可指定响应状态、重定向地址和传输耗时。 */
function slice_range(
  content: Uint8Array<ArrayBuffer>,
  range_header: string | null,
  options: {
    status?: number;
    final_url?: string;
    duration_ms?: number;
    signal?: RequestInit["signal"];
  } = {},
): Response {
  const { status = 206, final_url, duration_ms, signal } = options;
  const match = range_header?.match(/^bytes=(\d+)-(\d+)$/u);
  if (!match) throw new Error(`Unexpected range: ${range_header}`);
  const start = Number(match[1]);
  const end = Math.min(content.byteLength - 1, Number(match[2]));
  const slice = content.subarray(start, end + 1);
  const body =
    duration_ms === undefined
      ? slice
      : new ReadableStream<Uint8Array>({
          async start(controller) {
            const mid = Math.floor(slice.length / 2);
            await delay_abortable(duration_ms / 2, signal);
            controller.enqueue(slice.subarray(0, mid));
            await delay_abortable(duration_ms / 2, signal);
            controller.enqueue(slice.subarray(mid));
            controller.close();
          },
        });
  const response = new Response(body, {
    status,
    headers: {
      "content-length": String(slice.byteLength),
      "content-range": `bytes ${start}-${end}/${content.byteLength}`,
    },
  });
  if (final_url) Object.defineProperty(response, "url", { value: final_url });
  return response;
}

/** 交替推进假时钟与短暂真实 I/O 等待，确保大文件磁盘落盘与假时钟定时器稳定收尾。 */
async function advance_until_settled(
  task: Promise<unknown>,
  max_ms: number,
  step_ms = 100,
): Promise<void> {
  let settled = false;
  void task.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  let elapsed = 0;
  while (!settled) {
    await new Promise<void>((resolve) => real_set_timeout(resolve, 1));
    if (settled) break;
    if (vi.getTimerCount() > 0) {
      if (elapsed >= max_ms) throw new Error(`下载超过 ${max_ms} ms`);
      await vi.advanceTimersByTimeAsync(step_ms);
      elapsed += step_ms;
    }
  }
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

it("返回 200 和 Content-Range 的备源接管后断流，原源可续传且进度不倒退", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-dynamic-"));
  const large = patterned_bytes(40 * ONE_MB);
  const target = path.join(tmp.path, "nested/release.zip");
  const selected_mirrors: string[] = [];
  const progresses: number[] = [];
  const gh_signed = "https://gh-signed.example/release.zip";
  let cf_chunks = 0;
  let cf_aborted = 0;

  const pending = download({
    target_path: target,
    urls: ["https://cf", "https://gh"],
    sha256: sha256_of(large),
    on_mirror: (url) => selected_mirrors.push(url),
    on_progress: (progress) => progresses.push(progress.downloaded_bytes),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      const is_probe = range === "bytes=0-0";
      if (url === "https://cf") {
        if (is_probe) {
          await delay_abortable(100, init?.signal);
          return slice_range(large, range);
        }
        if (selected_mirrors.includes("https://gh")) return slice_range(large, range);
        const seq = ++cf_chunks;
        // 模拟 CF 首块边缘突发快、后续块显著降速；切源时在途慢块应被抢占中止。
        const duration = seq === 1 ? 100 : 8_000;
        init?.signal?.addEventListener("abort", () => {
          cf_aborted += 1;
        });
        return slice_range(large, range, { duration_ms: duration, signal: init?.signal });
      }
      if (url === "https://gh" && is_probe) {
        // 模拟 GH 双跳 302 耗时 6.5 秒（超过旧 4 秒死线）但持续下载极快。
        await delay_abortable(6_500, init?.signal);
        return slice_range(large, range, { status: 200, final_url: gh_signed });
      }
      // 试跑成功后让新源持续失败，只有回到原源才能完成。
      if (selected_mirrors.includes("https://gh")) return new Response(null, { status: 502 });
      if (url !== gh_signed) throw new Error("未复用签名直链");
      return slice_range(large, range, { status: 200, duration_ms: 400, signal: init?.signal });
    },
  });

  await advance_until_settled(pending, 12_000, 200);
  await pending;

  expect(selected_mirrors).toEqual(["https://cf", "https://gh", "https://cf"]);
  expect(cf_aborted).toBeGreaterThan(0);

  expect(fs.readFileSync(target).equals(large)).toBe(true);
  for (let i = 1; i < progresses.length; i += 1) {
    expect(progresses[i]!).toBeGreaterThanOrEqual(progresses[i - 1]!);
  }
});

it("小文件收到带 Content-Range 的 200 后取消慢源并取回完整内容", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-small-"));
  const content = new Uint8Array(Buffer.from("fast-mirror-payload"));
  const target = path.join(tmp.path, "small.txt");
  let blackhole_signal: AbortSignal | undefined;
  let cancelled_before_chunk = false;

  await download({
    target_path: target,
    urls: ["https://blackhole", "https://fast-small"],
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (url === "https://blackhole") {
        if (range !== "bytes=0-0") throw new Error("Unexpected fallback");
        blackhole_signal = init?.signal ?? undefined;
        return await wait_for_abort(blackhole_signal);
      }
      // 下载结束时会统一取消所有探路请求，需在取块时观察慢源是否已停止。
      if (range !== "bytes=0-0") cancelled_before_chunk = blackhole_signal?.aborted === true;
      return slice_range(content, range, { status: 200 });
    },
  });

  expect(cancelled_before_chunk).toBe(true);
  expect(fs.readFileSync(target).equals(content)).toBe(true);
});

it("备源试跑停滞时，主源及时接回未完成的区间", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-slow-trial-"));
  const content = patterned_bytes(24 * ONE_MB);
  const target = path.join(tmp.path, "fast-wins.bin");
  const mirrors: string[] = [];
  let slow_trial_aborted = false;

  const pending = download({
    target_path: target,
    urls: ["https://fast", "https://slow-backup"],
    sha256: sha256_of(content),
    on_mirror: (url) => mirrors.push(url),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        await delay_abortable(url === "https://fast" ? 50 : 120, init?.signal);
        return slice_range(content, range);
      }
      if (url === "https://fast") {
        return slice_range(content, range, { duration_ms: 150, signal: init?.signal });
      }
      // 备源试跑块挂起超过动态预算（2.5 秒）后应自动中止并交还主源完成。
      init?.signal?.addEventListener("abort", () => {
        slow_trial_aborted = true;
      });
      const match = range!.match(/^bytes=(\d+)-(\d+)$/u)!;
      return new Response(abortable_stream(init?.signal, content.subarray(0, 64 * 1024)), {
        status: 206,
        headers: { "content-range": `bytes ${match[1]}-${match[2]}/${content.byteLength}` },
      });
    },
  });

  await advance_until_settled(pending, 4_000, 200);
  await pending;

  expect(slow_trial_aborted).toBe(true);
  expect(mirrors).toEqual(["https://fast"]);
  expect(fs.readFileSync(target).equals(content)).toBe(true);
});

it("并发分块按序落盘，签名失效或单块停滞时从原址重试", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-chunked-"));
  const content = patterned_bytes(9 * ONE_MB + 123);

  // 1) 乱序并发顺序落盘 + 复用 302 直链遇 403 退避后回退原址刷新。
  const t1 = path.join(tmp.path, "release.zip");
  const origin = "https://github.example/v1/release.zip";
  const signed_v1 = "https://objects.example/v1";
  const signed_v2 = "https://objects.example/v2";
  const calls: string[] = [];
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
      const next_url = url === origin ? (expired_once ? signed_v2 : signed_v1) : url;
      return slice_range(content, range, { final_url: next_url });
    },
  });
  await expired_hit.promise;
  await vi.advanceTimersByTimeAsync(600);
  await p_refresh;
  expect(calls).toContain(signed_v1);
  expect(calls.slice(calls.indexOf(signed_v1) + 1)).toContain(origin);
  expect(fs.readFileSync(t1).equals(content)).toBe(true);

  // 2) 单块停滞后回退原址重试。
  const t2 = path.join(tmp.path, "retry.zip");
  const stall_started = Promise.withResolvers<void>();
  let stalled_once = false;
  const pending = download({
    target_path: t2,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (url === "https://b") return new Response(null, { status: 503 });
      if (range?.startsWith(`bytes=${FOUR_MB}-`) && !stalled_once) {
        stalled_once = true;
        stall_started.resolve();
        return new Response(
          abortable_stream(init?.signal, content.subarray(FOUR_MB, FOUR_MB + 64 * 1024)),
          {
            status: 206,
            headers: {
              "content-range": `bytes ${FOUR_MB}-${2 * FOUR_MB - 1}/${content.byteLength}`,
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

  expect(fs.readFileSync(t2).equals(content)).toBe(true);
});

it("首源停滞或分块失败后，次源按 Content-Range 续传已落盘的断点", async () => {
  vi.useFakeTimers();
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-failover-"));

  // 首源整包传输停滞，次源同样返回 `200`，但带有 `Content-Range`。
  const small = Buffer.from("0123456789abcdef");
  const small_target = path.join(tmp.path, "small.bin");
  const first_written = Promise.withResolvers<void>();
  const ranges_b: Array<string | null> = [];
  const p1 = download({
    target_path: small_target,
    urls: ["https://a", "https://b"],
    on_progress: () => first_written.resolve(),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (url === "https://a") {
        return new Response(abortable_stream(init?.signal, small.subarray(0, 6)), {
          status: 200,
          headers: { "content-length": String(small.byteLength) },
        });
      }
      if (range === "bytes=0-0") return await wait_for_abort(init?.signal);
      ranges_b.push(range);
      return slice_range(new Uint8Array(small), range, { status: 200 });
    },
  });
  await first_written.promise;
  await advance_until_settled(p1, 20_000, 1_000);
  await p1;
  expect(ranges_b).toEqual([expect.stringMatching(/^bytes=6-\d+$/u)]);
  expect(fs.readFileSync(small_target)).toEqual(small);

  // 并发分块失败后，次源用 `206` 从非零偏移续传。
  const large = patterned_bytes(9 * ONE_MB);
  const large_target = path.join(tmp.path, "large.zip");
  const mirror_b_starts: number[] = [];
  const p2 = download({
    target_path: large_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(large),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      const start = Number(range?.match(/^bytes=(\d+)-/u)?.[1] ?? NaN);
      if (url === "https://a") {
        if (start === 0) return slice_range(large, range);
        return new Response(null, { status: 502 });
      }
      if (range === "bytes=0-0") return await wait_for_abort(init?.signal);
      mirror_b_starts.push(start);
      return slice_range(large, range);
    },
  });
  await advance_until_settled(p2, 2_000);
  await p2;
  expect(mirror_b_starts[0]).toBeGreaterThan(0);
  expect(fs.readFileSync(large_target).equals(large)).toBe(true);
});

it("缺少摘要且分段响应未声明总长时，不把局部响应发布为完整文件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-partial-"));
  for (const status of [206, 200]) {
    const target = path.join(tmp.path, `model-${status}.bin`);
    await expect(
      download({
        target_path: target,
        urls: ["https://a"],
        fetch: async () =>
          new Response("part", { status, headers: { "content-range": "bytes 0-3/*" } }),
      }),
    ).rejects.toThrow();
    expect(fs.existsSync(target)).toBe(false);
  }
});

it("无 Content-Range 的 200 覆盖旧断点，416 且本地断点已完整并匹配摘要时直接发布", async () => {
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
    urls: ["https://a", "https://b"],
    sha256: sha256_of(c2),
    fetch: async (url, init) => {
      if (url === "https://b") return await wait_for_abort(init?.signal);
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${c2.byteLength}` },
      });
    },
  });
  expect(fs.readFileSync(t2)).toEqual(c2);
  expect(fs.existsSync(`${t2}.part`)).toBe(false);
});

it("旧断点摘要不符清空当前源重试，从零不符切源并汇总全败错误", async () => {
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
  const notified: string[] = [];
  const error = await download({
    target_path: fail_target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(valid),
    on_mirror: (url) => notified.push(url),
    fetch: async () => new Response("wrong"),
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).message).toContain("https://a");
  expect((error as AggregateError).message).toContain("https://b");
  expect((error as AggregateError).message).toMatch(/checksum mismatch/i);
  expect(notified).toEqual(["https://a", "https://b"]);
  expect(fs.existsSync(`${fail_target}.part`)).toBe(false);

  // 主源本身正确，只有混入坏块才会触发从零重下。
  const mixed_target = path.join(tmp.path, "mixed.bin");
  const clean = patterned_bytes(12 * ONE_MB);
  const corrupt = new Uint8Array(clean);
  for (let i = 0; i < corrupt.byteLength; i += FOUR_MB) {
    corrupt[i] = (corrupt[i] ?? 0) ^ 0xff;
  }
  let clean_starts = 0;
  await download({
    target_path: mixed_target,
    urls: ["https://clean", "https://corrupt"],
    sha256: sha256_of(clean),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      if (url === "https://corrupt") return slice_range(corrupt, range);
      if (range !== "bytes=0-0" && range?.startsWith("bytes=0-")) clean_starts++;
      return slice_range(clean, range);
    },
  });
  expect(clean_starts).toBeGreaterThan(1);
  expect(fs.readFileSync(mixed_target).equals(clean)).toBe(true);
});

it("取消探路与下载中途取消均原样抛因并保留断点文件", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-abort-"));

  const probe_ctrl = new AbortController();
  const probe_reason = new Error("cancel probe");
  const probe_started = Promise.withResolvers<void>();
  const probe_p = download({
    target_path: path.join(tmp.path, "probe.bin"),
    urls: ["https://a", "https://b"],
    signal: probe_ctrl.signal,
    fetch: (_url, init) => {
      probe_started.resolve();
      return wait_for_abort(init?.signal);
    },
  });
  await probe_started.promise;
  probe_ctrl.abort(probe_reason);
  await expect(probe_p).rejects.toBe(probe_reason);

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

it("提交遇到占用时取消下载，保留完整断点且不再发布", async () => {
  using tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-commit-"));
  const target = path.join(tmp.path, "model.bin");
  const controller = new AbortController();
  const reason = new Error("cancel before retry");
  vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
    controller.abort(reason);
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  await expect(
    download({
      target_path: target,
      urls: ["https://a"],
      signal: controller.signal,
      fetch: async () => new Response("model", { headers: { "content-length": "5" } }),
    }),
  ).rejects.toBe(reason);
  expect(fs.readFileSync(`${target}.part`, "utf8")).toBe("model");
  expect(fs.existsSync(target)).toBe(false);
});
