import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { BINARY_IO_CHUNK_BYTES, copy_range, read_bytes, write_bytes } from "./binary";

it("范围读写处理短读短写、偏移、截断与零进展写入", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-binary-block-"));
  const src = path.join(temp.path, "source");
  const dst = path.join(temp.path, "output");
  const payload = Buffer.from("short read and write");
  fs.writeFileSync(src, Buffer.concat([Buffer.from("_"), payload]));
  await using input = await fs.promises.open(src, "r");
  await using output = await fs.promises.open(dst, "wx+");
  const orig_read = input.read.bind(input);
  const orig_write = output.write.bind(output);
  Object.assign(input, {
    read: (b: Buffer, o: number, l: number, p: number) => orig_read(b, o, Math.min(l, 3), p),
  });
  Object.assign(output, {
    write: (b: Buffer, o: number, l: number, p: number) => orig_write(b, o, Math.min(l, 2), p),
  });

  expect((await read_bytes(input, 1, payload.length)).equals(payload)).toBe(true);
  await write_bytes(output, Buffer.from("pre"), 0);
  await write_bytes(output, payload, 3);
  expect(fs.readFileSync(dst).equals(Buffer.concat([Buffer.from("pre"), payload]))).toBe(true);
  await expect(read_bytes(input, payload.length, 2)).rejects.toThrow("Truncated");

  Object.assign(output, { write: async (buffer: Buffer) => ({ bytesWritten: 0, buffer }) });
  await expect(write_bytes(output, Buffer.from("data"), 0)).rejects.toThrow("Failed to write");
  await expect(
    copy_range(input, output, 0, 7, 0, AbortSignal.abort(new Error("cancelled"))),
  ).rejects.toThrow("cancelled");
});

it("跨块复制保留完整字节和偏移，块间取消停止后续写入", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-binary-copy-"));
  const src = path.join(temp.path, "source");
  const dst = path.join(temp.path, "output");
  const payload = Buffer.alloc(BINARY_IO_CHUNK_BYTES + 23).fill(
    Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
  );
  fs.writeFileSync(src, Buffer.concat([Buffer.from("_"), payload]));
  await using input = await fs.promises.open(src, "r");
  await using output = await fs.promises.open(dst, "wx+");
  const orig_write = output.write.bind(output);

  await write_bytes(output, Buffer.from("pre"), 0);
  await copy_range(input, output, 1, payload.length, 3);
  expect(fs.readFileSync(dst).equals(Buffer.concat([Buffer.from("pre"), payload]))).toBe(true);

  const controller = new AbortController();
  Object.assign(output, {
    write: async (b: Buffer, o: number, l: number, p: number) => {
      const res = await orig_write(b, o, l, p);
      controller.abort(new Error("cancelled between blocks"));
      return res;
    },
  });
  await output.truncate(0);
  await expect(copy_range(input, output, 1, payload.length, 0, controller.signal)).rejects.toThrow(
    "cancelled between blocks",
  );
  expect(fs.readFileSync(dst).equals(payload.subarray(0, BINARY_IO_CHUNK_BYTES))).toBe(true);
});
