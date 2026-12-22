import { expect, it } from "vitest";

import { is_first_party_pi_provider } from "./pi-providers";

it("模型匹配只优先采用已登记的原厂供应商", () => {
  expect(is_first_party_pi_provider("openai")).toBe(true);
  expect(is_first_party_pi_provider("openrouter")).toBe(false);
  expect(is_first_party_pi_provider("unknown-provider")).toBe(false);
});
