import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { download } from "./downloader";

afterEach(() => {
  vi.useRealTimers();
});

/** 计算测试载荷的 SHA-256 十六进制摘要。 */
function sha256_of(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

it("读满首段后取消慢探针，用胜出镜像下载并上报进度", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-success-"));
  const target = path.join(temporary.path, "nested/model.bin");
  const content = Buffer.from("verified payload");
  const cancel = vi.fn();
  const pull = (body: ReadableStreamDefaultController<Uint8Array>) =>
    body.enqueue(new Uint8Array(128 * 1024));
  let slow_signal: AbortSignal | undefined;
  const downloads: string[] = [];

  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const range = new Headers(init?.headers).get("range");
    if (range === "bytes=0-262143") {
      if (url === "https://a") {
        slow_signal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream({
            start(body) {
              slow_signal?.addEventListener("abort", () => body.error(slow_signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 206 },
        );
      }
      // 模拟忽略 Range 的服务器，持续返回整包数据。
      return new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }));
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
  };

  const progress = vi.fn();
  await download({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    fetch,
    on_progress: progress,
  });

  expect(slow_signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(downloads).toEqual(["https://b"]);
  expect(fs.readFileSync(target)).toEqual(content);
  expect(progress).toHaveBeenCalledWith({
    downloaded_bytes: 8,
    total_bytes: content.byteLength,
    progress_percent: 50,
  });
});

it("探测失败后按原序尝试，首源断流后由次源通过 Range 206 续传完成", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-resume-"));
  const target = path.join(temporary.path, "model.bin");
  const content = Buffer.from("0123456789abcdef");
  const seen_ranges: Array<{ url: string; range: string | null }> = [];

  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const range = new Headers(init?.headers).get("range");
    if (range === "bytes=0-262143") return new Response(null, { status: 503 });
    seen_ranges.push({ url, range });
    if (url === "https://a") {
      // 返回声明 16 字节但仅写入 6 字节后提前截断的流。
      return new Response(content.subarray(0, 6), {
        status: 200,
        headers: { "content-length": String(content.byteLength) },
      });
    }
    expect(range).toBe("bytes=6-");
    return new Response(content.subarray(6), {
      status: 206,
      headers: {
        "content-range": `bytes 6-${content.byteLength - 1}/${content.byteLength}`,
      },
    });
  };

  await download({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: sha256_of(content),
    fetch,
  });

  expect(seen_ranges).toEqual([
    { url: "https://a", range: null },
    { url: "https://b", range: "bytes=6-" },
  ]);
  expect(fs.readFileSync(target)).toEqual(content);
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
      expect(new Headers(init?.headers).get("range")).toBe("bytes=5-");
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
  const requests: Array<{ url: string; range: string | null }> = [];

  await download({
    target_path: target,
    urls: ["https://a"],
    sha256: sha256_of(valid),
    fetch: async (url, init) => {
      const range = new Headers(init?.headers).get("range");
      requests.push({ url, range });
      if (range === "bytes=7-") {
        return new Response(valid.subarray(7), {
          status: 206,
          headers: { "content-range": `bytes 7-${valid.byteLength - 1}/${valid.byteLength}` },
        });
      }
      return new Response(valid, {
        status: 200,
        headers: { "content-length": String(valid.byteLength) },
      });
    },
  });

  expect(requests).toEqual([
    { url: "https://a", range: "bytes=7-" },
    { url: "https://a", range: null },
  ]);
  expect(fs.readFileSync(target)).toEqual(valid);

  // 从零下载摘要不符时直接切源，全部失败后清理残件。
  const fail_target = path.join(temporary.path, "fail.bin");
  const fail_attempts: string[] = [];
  await expect(
    download({
      target_path: fail_target,
      urls: ["https://a", "https://b"],
      sha256: sha256_of(valid),
      fetch: async (url, init) => {
        if (new Headers(init?.headers).get("range") === "bytes=0-262143")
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

it("取消探针时原样抛出取消原因并跳过下载", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-probe-abort-"));
  const controller = new AbortController();
  const reason = new Error("cancel probe");
  const started = Promise.withResolvers<void>();
  const downloads = vi.fn();

  const pending = download({
    target_path: path.join(temporary.path, "model.bin"),
    urls: ["https://a", "https://b"],
    signal: controller.signal,
    fetch: (_url, init) => {
      if (new Headers(init?.headers).get("range") !== "bytes=0-262143") {
        downloads();
        return Promise.resolve(new Response("unexpected"));
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        started.resolve();
      });
    },
  });
  await started.promise;
  controller.abort(reason);

  await expect(pending).rejects.toBe(reason);
  expect(downloads).not.toHaveBeenCalled();
});

it("下载中途取消时原样抛出取消原因并保留断点文件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-http-abort-"));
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
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(Buffer.from("partial"));
            init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "content-length": "100" } },
      ),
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
      if (range === "bytes=0-262143") return new Response(null, { status: 503 });
      if (url === "https://a") {
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(content.subarray(0, 5));
              init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 200, headers: { "content-length": String(content.byteLength) } },
        );
      }
      return new Response(content.subarray(5), {
        status: 206,
        headers: { "content-range": `bytes 5-${content.byteLength - 1}/${content.byteLength}` },
      });
    },
  });

  await first_written.promise;
  await vi.advanceTimersByTimeAsync(15_000);
  await pending;

  expect(fs.readFileSync(target)).toEqual(content);
});
