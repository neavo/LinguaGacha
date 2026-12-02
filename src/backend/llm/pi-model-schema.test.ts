import { expect, it } from "vitest";
import { valid_compat } from "./pi-model-schema";

it("远端目录可以保留 SDK 扩展，本地覆盖必须属于目标协议", () => {
  const extension = { futureOption: true };
  expect(valid_compat("openai-responses", extension)).toBe(true);
  expect(valid_compat("openai-responses", extension, true)).toBe(false);
  expect(valid_compat("openai-completions", { thinkingFormat: "invalid" })).toBe(false);
});
