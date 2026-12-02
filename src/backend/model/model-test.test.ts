import { expect, it, vi } from "vitest";
import { normalize_model_config } from "../../domain/model";
import type { LLMClientPort } from "../llm/llm-types";
import { GlobalOperationGate } from "../runtime-operation-gate";
import { ModelTest } from "./model-test";

const model = normalize_model_config({ api_key: "test-key" }, "test");

it("关闭时取消在途测试，释放运行租约并拒绝新测试", async () => {
  const started = Promise.withResolvers<void>();
  const request = vi.fn<LLMClientPort["request"]>(async (_body, signal) => {
    started.resolve();
    return new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  const gate = new GlobalOperationGate();
  const test = new ModelTest({ request }, gate);
  const rejected = expect(test.run({}, model)).rejects.toThrow();
  await started.promise;
  await test.dispose();
  await rejected;
  expect(gate.modelTest).toBe(false);
  await expect(test.run({}, model)).rejects.toMatchObject({ code: "runtime.disposed" });
});

it("Sakura 测试发送纯文本，空响应摘要同时供界面与日志使用", async () => {
  const warning = vi.fn();
  const test = new ModelTest(
    {
      request: async (body) => {
        const content = body.messages.at(-1)?.content;
        expect(content).toEqual(expect.any(String));
        expect(() => JSON.parse(String(content))).toThrow();
        return {
          cancelled: false,
          timeout: false,
          input_tokens: 2,
          reasoning_tokens: 0,
          output_tokens: 0,
          response_result: "  ",
          response_think: "",
        };
      },
    },
    new GlobalOperationGate(),
    { warning, info: vi.fn() },
  );
  const result = await test.run(
    {},
    {
      ...model,
      provider: "sakura",
      protocol: "openai-responses",
    },
  );
  expect(result.success).toBe(false);
  expect(result.error_reason).toBeTruthy();
  expect(warning).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ error: expect.objectContaining({ message: result.error_reason }) }),
  );
});
