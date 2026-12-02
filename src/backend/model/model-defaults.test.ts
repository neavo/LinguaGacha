import { expect, it } from "vitest";
import { providers } from "../../test/model-provider-fixture";
import { create_provider_model } from "./model-defaults";

it("新模型读取供应商初值，恢复已有配置时优先采用保存的选择", () => {
  const provider = { ...providers.resolve("custom"), thinking: { level: "HIGH" as const } };
  expect(create_provider_model(provider, "new", "en-US").thinking).toEqual(provider.thinking);
  const saved = { thinking: { level: "DEFAULT" }, provider: "old", id: "old" };
  expect(create_provider_model(provider, "restored", "en-US", saved)).toMatchObject({
    id: "restored",
    provider: provider.provider_id,
    thinking: saved.thinking,
  });
});
