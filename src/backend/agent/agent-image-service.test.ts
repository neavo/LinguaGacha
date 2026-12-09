import { expect, it, vi } from "vitest";

import {
  AGENT_IMAGE_MAX_EDGE,
  type AgentImageHostOperation,
  type AgentImageHostResult,
} from "../../shared/agent-image";
import { AGENT_IMAGE_POLICY, AgentImageService } from "./agent-image-service";

function webp(marker: number, size = 16): Uint8Array {
  const bytes = Buffer.alloc(size, marker);
  bytes.write("RIFF", 0);
  bytes.write("WEBP", 8);
  return bytes;
}

it("按内容与 maxEdge 隔离缓存、淘汰后重算且不破坏已返回结果", async () => {
  const large_edge = AGENT_IMAGE_MAX_EDGE;
  const small_edge = Math.floor(large_edge / 2);
  const host = vi.fn(async (req: AgentImageHostOperation) => ({
    bytes: webp(req.bytes[15]!, AGENT_IMAGE_POLICY.maxBytes),
    width: req.policy.maxEdge,
    height: 1,
    originalWidth: large_edge * 2,
    originalHeight: large_edge,
  }));
  const service = new AgentImageService(host);
  const source = webp(1);

  const small = await service.prepare(source, undefined, { maxEdge: small_edge });
  const options = { maxEdge: large_edge };
  const pending = service.prepare(source, undefined, options);
  options.maxEdge = small_edge; // 在途修改入参不能改变校验与缓存键。
  const large = await pending;
  expect([small.width, large.width]).toEqual([small_edge, large_edge]);
  expect(await service.prepare(source, undefined, { maxEdge: small_edge })).toBe(small);
  expect(host).toHaveBeenCalledTimes(2);

  // 内容变化重新处理；淘汰后已有结果不受影响，重读再计算。
  for (let marker = 2; marker <= 6; marker++) await service.prepare(webp(marker));
  const calls = host.mock.calls.length;
  expect(await service.prepare(webp(1), undefined, { maxEdge: small_edge })).toEqual(small);
  expect(host).toHaveBeenCalledTimes(calls + 1);
  expect(Buffer.from(small.data, "base64")[15]).toBe(1);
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
  pending.resolve({ bytes: webp(2), width: 1, height: 1, originalWidth: 1, originalHeight: 1 });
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
  pending.resolve({ bytes: source, width: 1, height: 1, originalWidth: 1, originalHeight: 1 });
  await rejected;
  await expect(service.prepare(source)).rejects.toMatchObject({ code: "runtime.cancelled" });
  expect(host).toHaveBeenCalledOnce();
});
