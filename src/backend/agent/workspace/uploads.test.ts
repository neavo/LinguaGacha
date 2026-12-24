import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { spy_rename } from "../../../test/native-fs-fixture";

import { NativeFs } from "../../../native/native-fs";
import type { AgentFileAttachment } from "../../../shared/agent";
import { AgentUploadStore } from "./uploads";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 每个上传目录只归本次用例所有。 */
function store(save?: (file: AgentFileAttachment) => Promise<void>) {
  const native = new NativeFs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-uploads-"));
  roots.push(root);
  return { root, native, uploads: new AgentUploadStore(root, native, [], save) };
}

/** 按给定分块模拟请求体。 */
function stream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

it("原样保存任意字节、空文件与跨分块图片头，隔离同名并支持重开过滤缺失文件", async () => {
  const { root, uploads } = store();
  const bin = Uint8Array.from([0, 255, 128, 1, 2]);
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 12]);
  const first = await uploads.upload(
    "参考 图(最终).zip",
    stream(bin.subarray(0, 2), bin.subarray(2)),
    new AbortController().signal,
  );
  const second = await uploads.upload("参考 图(最终).zip", stream(), new AbortController().signal);
  const image = await uploads.upload(
    "no-extension",
    stream(png.subarray(0, 3), png.subarray(3)),
    new AbortController().signal,
  );

  expect(first).toMatchObject({ name: "参考 图(最终).zip", size: 5, imageMimeType: null });
  expect(second.path).not.toBe(first.path);
  expect(fs.readFileSync(path.join(root, first.path)).equals(Buffer.from(bin))).toBe(true);
  expect(fs.statSync(path.join(root, second.path)).size).toBe(0);
  expect(image.imageMimeType).toBe("image/png");
  expect(Buffer.from(uploads.read_image(image.uploadId)).equals(png)).toBe(true);
  expect(() => uploads.get("missing")).toThrow();

  await uploads.close();
  expect(() => uploads.get(first.uploadId)).toThrow();
  expect(fs.readdirSync(path.join(root, "uploads")).some((n) => n.endsWith(".part"))).toBe(false);

  // 重开保留完整文件，已删除的文件不阻断其它附件恢复。
  fs.unlinkSync(path.join(root, second.path));
  const restored = new AgentUploadStore(
    root,
    new NativeFs(),
    JSON.parse(JSON.stringify([first, second])),
  );
  expect(restored.list()).toEqual([first]);
  expect(() => restored.get(second.uploadId)).toThrow(
    expect.objectContaining({ code: "file.not_found" }),
  );
  await restored.close();
});

it("重命名期间取消上传，回收已落盘文件且不登记附件", async () => {
  const controller = new AbortController();
  const save = vi.fn();
  const { root, native, uploads } = store(save);
  spy_rename(native, async (_from, _to, move) => {
    await move();
    controller.abort(new Error("cancel upload"));
  });
  await expect(uploads.upload("late.bin", stream(), controller.signal)).rejects.toThrow(
    "cancel upload",
  );
  expect(save).not.toHaveBeenCalled();
  expect(fs.readdirSync(path.join(root, "uploads"))).toEqual([]);
});

it("登记失败回收文件并支持重试，登记期间关闭等待收尾且保留已提交文件", async () => {
  let fail = true;
  const records: AgentFileAttachment[] = [];
  const { root, uploads } = store(async (file) => {
    if (fail) throw new Error("登记失败");
    records.push(file);
  });
  const upload = () =>
    uploads.upload("retry.txt", stream(Uint8Array.of(9)), new AbortController().signal);
  await expect(upload()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(fs.readdirSync(path.join(root, "uploads"))).toEqual([]);
  fail = false;
  const file = await upload();
  await uploads.close();
  expect(new AgentUploadStore(root, new NativeFs(), records).find_by_path(file.path)).toEqual(file);

  // 登记期间 close 等待提交收尾，已提交文件重开可读。
  const saving = Promise.withResolvers<AgentFileAttachment>();
  const saved = Promise.withResolvers<void>();
  const { root: root2, uploads: u2 } = store(async (f) => {
    saving.resolve(f);
    await saved.promise;
  });
  const pending = u2.upload("saved.txt", stream(Uint8Array.of(9)), new AbortController().signal);
  const record = await saving.promise;
  const rejected = expect(pending).rejects.toMatchObject({ code: "runtime.cancelled" });
  const closing = u2.close();
  saved.resolve();
  await closing;
  await rejected;
  expect(new AgentUploadStore(root2, new NativeFs(), [record]).get(record.uploadId)).toEqual(
    record,
  );
});

it("关闭取消等待中的流读取，清理 .part 半成品且新实例可继续上传", async () => {
  const { root, uploads } = store();
  let cancelled = false;
  const pending = uploads.upload(
    "late.bin",
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    new AbortController().signal,
  );
  const rejected = expect(pending).rejects.toMatchObject({ code: "runtime.cancelled" });
  await uploads.close();
  await rejected;
  expect(cancelled).toBe(true);
  expect(fs.readdirSync(path.join(root, "uploads")).some((n) => n.endsWith(".part"))).toBe(false);

  const reopened = new AgentUploadStore(root, new NativeFs());
  const next = await reopened.upload(
    "next.bin",
    stream(Uint8Array.of(9)),
    new AbortController().signal,
  );
  expect(reopened.get(next.uploadId).size).toBe(1);
});
