import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import { download_with_aria2, type Aria2Spawn } from "./aria2-download";

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
};

function fake_spawn(
  run: (context: {
    executable: string;
    args: string[];
    input_path: string;
    child: FakeChild;
  }) => void,
): Aria2Spawn {
  return ((executable: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    }) as FakeChild;
    const input_path = args.find((value) => value.startsWith("--input-file="))?.slice(13);
    if (input_path === undefined) throw new Error("Missing aria2 input file.");
    queueMicrotask(() => run({ executable, args, input_path, child }));
    return child;
  }) as unknown as Aria2Spawn;
}

function output_path(input_path: string): string {
  const input = fs.readFileSync(input_path, "utf8");
  const directory = input.match(/^  dir=(.+)$/mu)?.[1];
  const output = input.match(/^  out=(.+)$/mu)?.[1];
  if (directory === undefined || output === undefined) throw new Error("Invalid aria2 input file.");
  return path.join(directory, output);
}

it("统一参数执行多源下载、上报进度并只发布完成文件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-success-"));
  const target = path.join(temporary.path, "nested/model.bin");
  const stats = path.join(temporary.path, "cache/server-stat.txt");
  const progress = vi.fn();
  const output = vi.fn();
  const spawn = fake_spawn(({ executable, input_path, child }) => {
    expect(executable).toBe("custom-aria2");
    expect(fs.readFileSync(input_path, "utf8")).toContain("https://a\thttps://b");
    fs.writeFileSync(output_path(input_path), "verified");
    child.stdout.write("[#1 8B/16B(50%) CN:1 DL:8B]\n");
    child.stderr.write("diagnostic");
    child.emit("close", 0);
  });

  await download_with_aria2({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: "ab".repeat(32),
    server_stat_path: stats,
    executable_path: "custom-aria2",
    spawn,
    on_progress: progress,
    on_output: output,
  });

  expect(fs.readFileSync(target, "utf8")).toBe("verified");
  expect(fs.existsSync(`${target}.part.input`)).toBe(false);
  expect(fs.existsSync(stats)).toBe(true);
  expect(progress).toHaveBeenCalledWith({
    downloaded_bytes: 8,
    total_bytes: 16,
    progress_percent: 50,
  });
  expect(output).toHaveBeenCalledWith("stderr", expect.any(Buffer));
});

it("摘要失败后清理残件并按镜像顺序单独重试", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-retry-"));
  const target = path.join(temporary.path, "model.bin");
  const attempts: string[] = [];
  let attempt = 0;
  const spawn = fake_spawn(({ input_path, child }) => {
    attempts.push(fs.readFileSync(input_path, "utf8").split("\n", 1)[0]!);
    attempt += 1;
    if (attempt === 1) {
      fs.writeFileSync(output_path(input_path), "wrong");
      fs.writeFileSync(`${output_path(input_path)}.aria2`, "control");
      child.emit("close", 32);
    } else if (attempt === 2) {
      expect(fs.existsSync(`${output_path(input_path)}.aria2`)).toBe(false);
      fs.writeFileSync(output_path(input_path), "partial");
      child.emit("close", 1);
    } else {
      expect(fs.existsSync(output_path(input_path))).toBe(false);
      fs.writeFileSync(output_path(input_path), "verified");
      child.emit("close", 0);
    }
  });

  await download_with_aria2({
    target_path: target,
    urls: ["https://a", "https://b"],
    sha256: "ab".repeat(32),
    server_stat_path: path.join(temporary.path, "server-stat.txt"),
    spawn,
  });

  expect(attempts).toEqual(["https://a\thttps://b", "https://a", "https://b"]);
  expect(fs.readFileSync(target, "utf8")).toBe("verified");
});

it("取消时终止 aria2 并保留断点文件", async () => {
  using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-aria2-abort-"));
  const target = path.join(temporary.path, "model.bin");
  const controller = new AbortController();
  const reason = new Error("cancel download");
  const started = Promise.withResolvers<void>();
  const kills = vi.fn();
  const spawn = fake_spawn(({ input_path, child }) => {
    fs.writeFileSync(output_path(input_path), "partial");
    child.kill = () => {
      kills();
      queueMicrotask(() => child.emit("close", null));
      return true;
    };
    started.resolve();
  });
  const download = download_with_aria2({
    target_path: target,
    urls: ["https://a"],
    server_stat_path: path.join(temporary.path, "server-stat.txt"),
    signal: controller.signal,
    spawn,
  });
  await started.promise;
  controller.abort(reason);

  await expect(download).rejects.toBe(reason);
  expect(kills).toHaveBeenCalledOnce();
  expect(fs.readFileSync(`${target}.part`, "utf8")).toBe("partial");
  expect(fs.existsSync(`${target}.part.input`)).toBe(false);
});
