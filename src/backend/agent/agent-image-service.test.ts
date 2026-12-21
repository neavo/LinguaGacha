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

  // 同一输入按需转 JPEG 与默认 WebP 隔离缓存，各自命中。
  const as_jpeg = await service.prepare_jpeg(webp(1));
  expect(as_jpeg.mimeType).toBe("image/jpeg");
  expect(await service.prepare_jpeg(webp(1))).toBe(as_jpeg);
  expect(host).toHaveBeenCalledTimes(2);

  // 40 张满额重图的 WebP + JPEG（80 条 ≈ 53.3 MiB）可稳态常驻，读取还会刷新 LRU 顺序。
  const second = await service.prepare(webp(2));
  for (let marker = 3; marker <= 79; marker++) await service.prepare(webp(marker));
  expect(await service.prepare(webp(1))).toBe(first);
  expect(await service.prepare_jpeg(webp(1))).toBe(as_jpeg);

  // 每条 512 KiB 对应约 0.667 MiB ASCII base64，累计 97 条（≈ 64.7 MiB）淘汰最早未读条目。
  for (let marker = 80; marker <= 96; marker++) await service.prepare(webp(marker));
  const calls = host.mock.calls.length;
  expect(await service.prepare(webp(2))).toEqual(second);
  expect(host).toHaveBeenCalledTimes(calls + 1);
  expect(Buffer.from(second.data, "base64")[15]).toBe(2);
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
