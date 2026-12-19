import { expect, it, vi } from "vitest";

import {
  AGENT_IMAGE_MAX_BYTES,
  type AgentImageHostOperation,
  type AgentImageHostResult,
} from "../../shared/agent-image";
import { AgentImageService } from "./agent-image-service";

/** 模拟宿主边界只需文件签名，尾部标记用于区分缓存条目。 */
function jpeg(marker: number, size = 16): Uint8Array {
  const bytes = Buffer.alloc(size, marker);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
}

it("按内容缓存、淘汰后重算且不破坏已返回结果", async () => {
  const host = vi.fn(async (req: AgentImageHostOperation) => ({
    bytes: jpeg(req.bytes[15]!, AGENT_IMAGE_MAX_BYTES),
    width: 1,
    height: 1,
  }));
  const service = new AgentImageService(host);

  const first = await service.prepare(jpeg(1));
  expect(await service.prepare(jpeg(1))).toBe(first);
  expect(host).toHaveBeenCalledOnce();

  // 每条 512 KiB 对应约 1.33 MiB UTF-16 base64，26 条足以触发 32 MiB LRU 淘汰。
  for (let marker = 2; marker <= 27; marker++) await service.prepare(jpeg(marker));
  const calls = host.mock.calls.length;
  expect(await service.prepare(jpeg(1))).toEqual(first);
  expect(host).toHaveBeenCalledTimes(calls + 1);
  expect(Buffer.from(first.data, "base64")[15]).toBe(1);
});

it("并发请求共享转换且单边取消不影响其它消费者；失败与非法格式不入缓存", async () => {
  const pending = Promise.withResolvers<AgentImageHostResult>();
  const webp = Buffer.from("RIFF0000WEBP"); // 合法输入格式，不能作为宿主规范化结果。
  const host = vi
    .fn()
    .mockRejectedValueOnce(new Error("decode failed"))
    .mockResolvedValueOnce({ bytes: webp, width: 1, height: 1 })
    .mockImplementationOnce(() => pending.promise);
  const service = new AgentImageService(host);

  await expect(service.prepare(new Uint8Array([1, 2]))).rejects.toMatchObject({
    code: "request.validation_failed",
  });
  expect(host).not.toHaveBeenCalled();

  await expect(service.prepare(webp)).rejects.toMatchObject({
    cause: { message: "decode failed" },
  });

  // 宿主返回非 JPEG 字节时拒绝入缓存。
  await expect(service.prepare(webp)).rejects.toMatchObject({
    code: "request.validation_failed",
    public_details: { reason: "invalid_image_result" },
  });

  const controller = new AbortController();
  const first = service.prepare(webp, controller.signal);
  const second = service.prepare(webp);
  const rejected = expect(first).rejects.toBeDefined();
  controller.abort();
  await rejected;
  pending.resolve({ bytes: jpeg(2), width: 1, height: 1 });
  await expect(second).resolves.toMatchObject({ mimeType: "image/jpeg" });
  expect(host).toHaveBeenCalledTimes(3);
});

it("clear 取消在途转换并拒绝后续新转换", async () => {
  const pending = Promise.withResolvers<AgentImageHostResult>();
  const host = vi.fn(() => pending.promise);
  const service = new AgentImageService(host);
  const source = jpeg(1);
  const req = service.prepare(source);
  const rejected = expect(req).rejects.toMatchObject({ code: "runtime.cancelled" });
  service.clear();
  pending.resolve({ bytes: source, width: 1, height: 1 });
  await rejected;
  await expect(service.prepare(source)).rejects.toMatchObject({ code: "runtime.cancelled" });
  expect(host).toHaveBeenCalledOnce();
});
