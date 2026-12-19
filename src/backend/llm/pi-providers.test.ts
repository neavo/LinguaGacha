import { expect, it } from "vitest";

import { is_first_party_pi_provider, resolve_pi_provider_streams } from "./pi-providers";

it("区分原厂与第三方供应商，且仅对带自定义流包装的供应商按支持协议按需复用原生流", () => {
  expect(is_first_party_pi_provider("openai")).toBe(true);
  expect(is_first_party_pi_provider("openrouter")).toBe(false);
  expect(is_first_party_pi_provider("opencode")).toBe(false);
  expect(is_first_party_pi_provider("vercel-ai-gateway")).toBe(false);
  expect(is_first_party_pi_provider("unknown-provider")).toBe(false);

  const first = resolve_pi_provider_streams("opencode", "openai-completions");
  expect(first).toBeDefined();
  expect(resolve_pi_provider_streams("opencode", "openai-responses")).toBe(first);
  expect(resolve_pi_provider_streams("opencode", "google-vertex")).toBeUndefined();

  // 无自定义流包装的已登记供应商及未知供应商统一交由通用协议适配器。
  expect(resolve_pi_provider_streams("openai", "openai-responses")).toBeUndefined();
  expect(resolve_pi_provider_streams("unknown-provider", "openai-completions")).toBeUndefined();
});
