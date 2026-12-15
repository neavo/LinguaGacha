import { expect, it, vi } from "vitest";

import {
  AGENT_IMAGE_MAX_BYTES,
  type AgentImageHostOperation,
  type AgentImageHostResult,
} from "../../shared/agent-image";
import { AgentImageService } from "./agent-image-service";

function webp(marker: number, size = 16): Uint8Array {
  const bytes = Buffer.alloc(size, marker);
  bytes.write("RIFF", 0);
  bytes.write("WEBP", 8);
  return bytes;
}

it("按内容缓存、淘汰后重算且不破坏已返回结果", async () => {
  const host = vi.fn(async (req: AgentImageHostOperation) => ({
    bytes: webp(req.bytes[15]!, AGENT_IMAGE_MAX_BYTES),
    width: 1,
    height: 1,
  }));
  const service = new AgentImageService(host);

  const first = await service.prepare(webp(1));
  expect(await service.prepare(webp(1))).toBe(first);
  expect(host).toHaveBeenCalledOnce();

  // 每条 512 KiB 对应约 1.33 MiB UTF-16 base64，26 条足以触发 32 MiB LRU 淘汰。
  for (let marker = 2; marker <= 27; marker++) await service.prepare(webp(marker));
  const calls = host.mock.calls.length;
  expect(await service.prepare(webp(1))).toEqual(first);
  expect(host).toHaveBeenCalledTimes(calls + 1);
  expect(Buffer.from(first.data, "base64")[15]).toBe(1);
});

it("并发请求共享转换且单边取消不影响其它消费者；失败与非法格式不入缓存", async () => {
  const pending = Promise.withResolvers<AgentImageHostResult>();
  const host = vi
    .fn()
    .mockRejectedValueOnce(new Error("decode failed"))
    .mockImplementationOnce(() => pending.promise);
  const service = new AgentImageService(host);

  await expect(service.prepare(new Uint8Array([1, 2]))).rejects.toMatchObject({
    code: "request.validation_failed",
  });
  expect(host).not.toHaveBeenCalled();

  await expect(service.prepare(webp(1))).rejects.toMatchObject({
    cause: { message: "decode failed" },
  });

  const controller = new AbortController();
  const first = service.prepare(webp(1), controller.signal);
  const second = service.prepare(webp(1));
  const rejected = expect(first).rejects.toBeDefined();
  controller.abort();
  await rejected;
  pending.resolve({ bytes: webp(2), width: 1, height: 1 });
  await expect(second).resolves.toMatchObject({ mimeType: "image/webp" });
  expect(host).toHaveBeenCalledTimes(2);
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
