import { expect, it, vi } from "vitest";

import {
  AGENT_IMAGE_MAX_BYTES,
  type AgentImageHostOperation,
  type AgentImageHostResult,
} from "../../shared/agent-image";
import { AgentImageService } from "./agent-image-service";

/** 模拟宿主边界只需文件签名，尾部标记用于区分缓存条目。 */
function webp(marker: number, size = 16): Uint8Array {
  const bytes = Buffer.alloc(size, marker);
  bytes.write("RIFF", 0);
  bytes.write("WEBP", 8);
  return bytes;
}

/** 用 JPEG 签名模拟另一种合法的宿主输出。 */
function jpeg(marker: number, size = 16): Uint8Array {
  const bytes = Buffer.alloc(size, marker);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
}

it("按内容和目标格式缓存、淘汰后重算且不破坏已返回结果", async () => {
  const host = vi.fn(async (req: AgentImageHostOperation) => ({
    bytes:
      req.outputMimeType === "image/jpeg"
        ? jpeg(req.bytes[15]!, AGENT_IMAGE_MAX_BYTES)
        : webp(req.bytes[15]!, AGENT_IMAGE_MAX_BYTES),
    width: 1,
    height: 1,
  }));
  const service = new AgentImageService(host);

  const first = await service.prepare(webp(1));
  expect(await service.prepare(webp(1))).toBe(first);
  expect(host).toHaveBeenCalledOnce();

  // 相同内容的新对象与重复使用的历史对象都复用 JPEG，WebP 缓存独立。
  const image = Object.freeze({
    type: "image" as const,
    mimeType: "image/webp",
    data: Buffer.from(webp(1)).toString("base64"),
  });
  const as_jpeg = await service.prepare_content(image, "image/jpeg");
  expect(as_jpeg.mimeType).toBe("image/jpeg");
  expect(await service.prepare_content({ ...image }, "image/jpeg")).toBe(as_jpeg);
  expect(await service.prepare_content(image, "image/webp")).toBe(first); // 同一冻结对象请求 WebP 与 JPEG 不串键。
  expect(host).toHaveBeenCalledTimes(2);

  // 40 张满额图片的两种格式可同时驻留。先刷新 JPEG 再刷新 WebP，让 JPEG 先被淘汰。
  expect(await service.prepare_content(image, "image/jpeg")).toBe(as_jpeg);
  for (let marker = 2; marker <= 79; marker++) await service.prepare(webp(marker));
  expect(await service.prepare(webp(1))).toBe(first);

  // 原图仍在历史中，弱索引也不能绕过 64 MiB 容量限制。
  for (let marker = 80; marker <= 96; marker++) await service.prepare(webp(marker));
  const calls = host.mock.calls.length;
  expect(await service.prepare_content(image, "image/jpeg")).toEqual(as_jpeg);
  expect(host).toHaveBeenCalledTimes(calls + 1);
  expect(Buffer.from(as_jpeg.data, "base64")[15]).toBe(1);
});

it("并发请求共享转换且单边取消不影响其它消费者；失败与非法格式不入缓存", async () => {
  const pending = Promise.withResolvers<AgentImageHostResult>();
  const source = jpeg(1); // 合法输入格式，默认准备不能将其作为 WebP 结果接收。
  const host = vi
    .fn()
    .mockRejectedValueOnce(new Error("decode failed"))
    .mockResolvedValueOnce({ bytes: source, width: 1, height: 1 })
    .mockImplementationOnce(() => pending.promise);
  const service = new AgentImageService(host);

  await expect(service.prepare(new Uint8Array([1, 2]))).rejects.toMatchObject({
    code: "request.validation_failed",
  });
  expect(host).not.toHaveBeenCalled();

  await expect(service.prepare(source)).rejects.toMatchObject({
    cause: { message: "decode failed" },
  });

  // 宿主返回与目标格式不符的字节时拒绝入缓存。
  await expect(service.prepare(source)).rejects.toMatchObject({
    code: "request.validation_failed",
    public_details: { reason: "invalid_image_result" },
  });

  const controller = new AbortController();
  const first = service.prepare(source, controller.signal);
  const second = service.prepare(source);
  const rejected = expect(first).rejects.toBeDefined();
  controller.abort();
  await rejected;
  pending.resolve({ bytes: webp(2), width: 1, height: 1 });
  await expect(second).resolves.toMatchObject({ mimeType: "image/webp" });
  expect(host).toHaveBeenCalledTimes(3);
});

it("clear 取消在途转换并拒绝后续新转换", async () => {
  const pending = Promise.withResolvers<AgentImageHostResult>();
  const host = vi.fn(() => pending.promise);
  const service = new AgentImageService(host);
  const source = webp(1);
  const req = service.prepare(source);
  const rejected = expect(req).rejects.toMatchObject({ code: "runtime.cancelled" });
  service.clear();
  pending.resolve({ bytes: source, width: 1, height: 1 });
  await rejected;
  await expect(service.prepare(source)).rejects.toMatchObject({ code: "runtime.cancelled" });
  expect(host).toHaveBeenCalledOnce();
});
