import type { spawn as spawn_process } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import { download_with_aria2 } from "./aria2-download";

const aria2 = { executable_path: "test-aria2", sha256: "ab".repeat(32) };

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
};

/** 让测试在调用方订阅子进程事件后驱动进程输出和退出。 */
function fake_spawn(
  run: (context: { url: string; partial: string; child: FakeChild }) => void,
): typeof spawn_process {
  return ((_executable: string, args: string[]) => {
    const child: FakeChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    const directory = args.find((arg) => arg.startsWith("--dir="))!.slice("--dir=".length);
    const output = args.find((arg) => arg.startsWith("--out="))!.slice("--out=".length);
    queueMicrotask(() => run({ url: args.at(-1)!, partial: path.join(directory, output), child }));
    return child;
  }) as unknown as typeof spawn_process;
}

it("读满首段后取消探针，只用胜出的镜像下载并上报进度", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-success-"));
  const target = path.join(temporary.path, "nested/model.bin");
  const cancel = vi.fn();
  const pull = (body: ReadableStreamDefaultController<Uint8Array>) =>
    body.enqueue(new Uint8Array(128 * 1024));
  let slow_signal: AbortSignal | undefined;
  const fetch = async (url: string, init?: RequestInit) => {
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
  };
  const progress = vi.fn();
  const output = vi.fn();
  const spawn = fake_spawn(({ url, partial, child }) => {
    expect(url).toBe("https://b");
    expect(slow_signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    fs.writeFileSync(partial, "verified");
    child.stdout.write("[#1 8B/");
    child.stdout.write("16B(50%) CN:1 DL:8B]\n");
    child.stderr.write("diagnostic");
    child.emit("close", 0);
  });

  await download_with_aria2({
    ...aria2,
    target_path: target,
    urls: ["https://a", "https://b"],
    fetch,
    spawn,
    on_progress: progress,
    on_output: output,
  });

  expect(fs.readFileSync(target, "utf8")).toBe("verified");
  expect(progress).toHaveBeenCalledWith({
    downloaded_bytes: 8,
    total_bytes: 16,
    progress_percent: 50,
  });
  expect(output).toHaveBeenCalledWith("stderr", expect.any(Buffer));
});

it("探测失败时按原顺序续传，摘要不符时清空旧断点并重试当前源", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-retry-"));
  const target = path.join(temporary.path, "model.bin");
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  const started = Promise.withResolvers<void>();
  const cancel = vi.fn();
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    if (url === "https://a")
      return Promise.resolve(new Response(new ReadableStream({ cancel }), { status: 503 }));
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      started.resolve();
    });
  };
  const attempts: string[] = [];
  const spawn = fake_spawn(({ url, partial, child }) => {
    attempts.push(url);
    if (attempts.length === 1) {
      fs.writeFileSync(partial, "damaged partial");
      fs.writeFileSync(`${partial}.aria2`, "control");
      child.emit("close", 1);
    } else if (attempts.length === 2) {
      expect(fs.readFileSync(partial, "utf8")).toBe("damaged partial");
      expect(fs.readFileSync(`${partial}.aria2`, "utf8")).toBe("control");
      child.emit("close", 32);
    } else {
      expect(fs.existsSync(partial)).toBe(false);
      expect(fs.existsSync(`${partial}.aria2`)).toBe(false);
      fs.writeFileSync(partial, "verified");
      child.emit("close", 0);
    }
  });

  const download = download_with_aria2({
    ...aria2,
    target_path: target,
    urls: ["https://a", "https://b"],
    fetch,
    spawn,
  });
  await started.promise;
  timeout.abort();
  await download;

  expect(cancel).toHaveBeenCalledOnce();
  expect(attempts).toEqual(["https://a", "https://b", "https://b"]);
  expect(fs.readFileSync(target, "utf8")).toBe("verified");
});

it("从零下载摘要不符时直接切源，全部失败后清理残件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-checksum-"));
  const target = path.join(temporary.path, "model.bin");
  const attempts: string[] = [];
  const spawn = fake_spawn(({ url, partial, child }) => {
    attempts.push(url);
    fs.writeFileSync(partial, "wrong");
    fs.writeFileSync(`${partial}.aria2`, "control");
    child.emit("close", 32);
  });

  await expect(
    download_with_aria2({
      ...aria2,
      target_path: target,
      urls: ["https://a", "https://b"],
      fetch: async () => new Response(null, { status: 503 }),
      spawn,
    }),
  ).rejects.toThrow(/checksum mismatch/i);

  expect(attempts).toEqual(["https://a", "https://b"]);
  expect(fs.readdirSync(temporary.path)).toEqual([]);
});

it("取消探针时原样抛出取消原因并跳过 aria2", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-probe-abort-"));
  const controller = new AbortController();
  const reason = new Error("cancel probe");
  const started = Promise.withResolvers<void>();
  const spawn = vi.fn((): never => {
    throw new Error("aria2 must not start after probe cancellation.");
  });
  const download = download_with_aria2({
    ...aria2,
    target_path: path.join(temporary.path, "model.bin"),
    urls: ["https://a", "https://b"],
    signal: controller.signal,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        started.resolve();
      }),
    spawn,
  });
  await started.promise;
  controller.abort(reason);

  await expect(download).rejects.toBe(reason);
  expect(spawn).not.toHaveBeenCalled();
});

it("取消时终止 aria2 并保留断点文件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-abort-"));
  const target = path.join(temporary.path, "model.bin");
  const controller = new AbortController();
  const reason = new Error("cancel download");
  const started = Promise.withResolvers<void>();
  const kills = vi.fn();
  const fetch = vi.fn();
  const spawn = fake_spawn(({ partial, child }) => {
    fs.writeFileSync(partial, "partial");
    fs.writeFileSync(`${partial}.aria2`, "control");
    child.kill = () => {
      kills();
      queueMicrotask(() => child.emit("close", null));
      return true;
    };
    started.resolve();
  });
  const download = download_with_aria2({
    ...aria2,
    target_path: target,
    urls: ["https://a"],
    fetch,
    signal: controller.signal,
    spawn,
  });
  await started.promise;
  controller.abort(reason);

  await expect(download).rejects.toBe(reason);
  expect(fetch).not.toHaveBeenCalled();
  expect(kills).toHaveBeenCalledOnce();
  expect(fs.readFileSync(`${target}.part`, "utf8")).toBe("partial");
  expect(fs.readFileSync(`${target}.part.aria2`, "utf8")).toBe("control");
  expect(fs.existsSync(target)).toBe(false);
});
