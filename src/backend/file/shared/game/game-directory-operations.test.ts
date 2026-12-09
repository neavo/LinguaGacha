import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../../native/native-fs";
import { GameDirectoryOperations } from "./game-directory-operations";

it("父子目录互斥、相邻目录并发推进、失败后释放占用", async () => {
  const operations = new GameDirectoryOperations();
  const root = path.resolve("game");
  const release = Promise.withResolvers<void>();
  const first = operations.run([root, root, path.join(root, "data")], () => release.promise);
  const rejected = vi.fn(async () => undefined);
  try {
    for (const directory of [root, path.dirname(root), path.join(root, "data")]) {
      await expect(
        operations.run([path.resolve("other"), directory], rejected),
      ).rejects.toMatchObject({
        code: "file.busy",
        public_details: { directory: new NativeFs().to_identity_path(directory) },
      });
    }
    expect(rejected).not.toHaveBeenCalled();
    await expect(
      operations.run([root + "2", path.resolve("other")], async () => "ok"),
    ).resolves.toBe("ok");
  } finally {
    release.resolve();
    await first;
  }
  const failure = new Error("operation failed");
  await expect(
    operations.run([root], async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  await expect(operations.run([root], async () => "released")).resolves.toBe("released");
});

it("调用方取消与停止均等待恢复完成再释放占用，停止期间拒绝新操作", async () => {
  const ops1 = new GameDirectoryOperations();
  const controller = new AbortController();
  const rel1 = Promise.withResolvers<void>();
  const job = ops1.run(
    ["game"],
    async (signal) => {
      await rel1.promise;
      signal.throwIfAborted();
    },
    controller.signal,
  );
  const rej = expect(job).rejects.toThrow("cancelled");
  try {
    controller.abort(new Error("cancelled"));
    await expect(ops1.run(["game"], async () => undefined)).rejects.toMatchObject({
      code: "file.busy",
    });
  } finally {
    rel1.resolve();
    await rej;
  }
  await expect(ops1.run(["game"], async () => undefined)).resolves.toBeUndefined();

  const ops2 = new GameDirectoryOperations();
  const rel2 = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const jobs = ["first", "second"].map((dir) =>
    ops2.run([dir], async (signal) => {
      signals.push(signal);
      await rel2.promise;
      signal.throwIfAborted();
    }),
  );
  const settled = Promise.allSettled(jobs);
  const finished = vi.fn();
  const stopping = Promise.all([ops2.stop(), ops2.stop()]).then(finished);
  try {
    expect(signals.every((s) => s.aborted)).toBe(true);
    await expect(ops2.run(["third"], async () => undefined)).rejects.toMatchObject({
      code: "runtime.disposed",
    });
    expect(finished).not.toHaveBeenCalled();
  } finally {
    rel2.resolve();
    await settled;
    await stopping;
  }
  expect((await settled).every((r) => r.status === "rejected")).toBe(true);
  expect(finished).toHaveBeenCalledOnce();
});
