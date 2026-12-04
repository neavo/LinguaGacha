import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import type { AgentFileAttachment } from "../../../shared/agent";
import { AgentUploadStore } from "./uploads";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
/** 每个场景使用独立目录，测试结束后统一回收。 */
function store(): { root: string; uploads: AgentUploadStore } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-uploads-"));
  roots.push(root);
  return { root, uploads: new AgentUploadStore(root, new NativeFs()) };
}
/** 用指定分块模拟上传请求体。 */
function stream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
}

it("任意字节和空文件原样保存，清理名称并隔离同名上传", async () => {
  const { root, uploads } = store();
  const bytes = Uint8Array.from([0, 255, 128, 1, 2]);
  const first = await uploads.upload(
    "参考 图(最终).zip",
    stream(bytes.subarray(0, 2), bytes.subarray(2)),
    new AbortController().signal,
  );
  const second = await uploads.upload("参考 图(最终).zip", stream(), new AbortController().signal);
  expect(first).toMatchObject({ name: "参考 图(最终).zip", size: 5, imageMimeType: null });
  expect(first.path).toMatch(/^uploads\/[^/\\]+\.zip$/u);
  expect(second.path).not.toBe(first.path);
  expect(fs.readFileSync(path.join(root, first.path)).equals(Buffer.from(bytes))).toBe(true);
  expect(fs.statSync(path.join(root, second.path)).size).toBe(0);
  expect(() => uploads.get("missing")).toThrow();
  await uploads.close();
  expect(() => uploads.get(first.uploadId)).toThrow();
  expect(fs.readdirSync(path.join(root, "uploads")).some((name) => name.endsWith(".part"))).toBe(
    false,
  );
});

it("图片按跨分块文件头识别，上传保留原字节", async () => {
  const { uploads } = store();
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 12]);
  const file = await uploads.upload(
    "no-extension",
    stream(bytes.subarray(0, 3), bytes.subarray(3)),
    new AbortController().signal,
  );
  expect(file.imageMimeType).toBe("image/png");
  expect(Buffer.from(uploads.read_image(file.uploadId)).equals(bytes)).toBe(true);
});

it("登记失败回收已移动的上传文件，重试后可恢复登记", async () => {
  const { root } = store();
  let fail = true;
  const records: AgentFileAttachment[] = [];
  const uploads = new AgentUploadStore(root, new NativeFs(), [], async (file) => {
    if (fail) throw new Error("登记失败");
    records.push(file);
  });
  const upload = () =>
    uploads.upload("retry.txt", stream(Uint8Array.of(9)), new AbortController().signal);
  await expect(upload()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(fs.readdirSync(path.join(root, "uploads"))).toEqual([]);
  expect(uploads.list()).toEqual([]);
  fail = false;
  const file = await upload();
  await uploads.close();
  expect(new AgentUploadStore(root, new NativeFs(), records).find_by_path(file.path)).toEqual(file);
});

it("登记期间关闭等待上传收尾，已提交的文件可在重开后读取", async () => {
  const { root } = store();
  const saving = Promise.withResolvers<AgentFileAttachment>();
  const saved = Promise.withResolvers<void>();
  const uploads = new AgentUploadStore(root, new NativeFs(), [], async (file) => {
    saving.resolve(file);
    await saved.promise;
  });
  const upload = uploads.upload(
    "saved.txt",
    stream(Uint8Array.of(9)),
    new AbortController().signal,
  );
  const record = await saving.promise;
  const rejected = expect(upload).rejects.toMatchObject({ code: "runtime.cancelled" });
  const closing = uploads.close();
  saved.resolve();
  await closing;
  await rejected;
  const restored = new AgentUploadStore(root, new NativeFs(), [record]);
  expect(restored.get(record.uploadId)).toEqual(record);
  expect(fs.readFileSync(path.join(root, record.path)).equals(Buffer.from([9]))).toBe(true);
});

it("关闭取消等待中的读取，清理半成品且旧身份不能进入新会话", async () => {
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
  expect(fs.readdirSync(path.join(root, "uploads")).some((name) => name.endsWith(".part"))).toBe(
    false,
  );
  const reopened = new AgentUploadStore(root, new NativeFs());
  const next = await reopened.upload(
    "next.bin",
    stream(Uint8Array.of(9)),
    new AbortController().signal,
  );
  expect(reopened.get(next.uploadId).size).toBe(1);
});

it("关闭保留完整文件，登记可重开，缺失文件不阻止其它附件恢复", async () => {
  const { root, uploads } = store();
  const first = await uploads.upload(
    "原名.txt",
    stream(Buffer.from("保留")),
    new AbortController().signal,
  );
  const missing = await uploads.upload(
    "已删除.txt",
    stream(Buffer.from("删除")),
    new AbortController().signal,
  );
  await uploads.close();
  fs.unlinkSync(path.join(root, missing.path));
  const restored = new AgentUploadStore(
    root,
    new NativeFs(),
    JSON.parse(JSON.stringify([first, missing])),
  );
  expect(restored.get(first.uploadId)).toEqual(first);
  expect(restored.list()).toEqual([first]);
  expect(fs.readFileSync(path.join(root, first.path), "utf8")).toBe("保留");
  expect(() => restored.get(missing.uploadId)).toThrow(
    expect.objectContaining({ code: "file.not_found" }),
  );
  await restored.close();
});
