import { expect, it } from "vitest";
import { read_model_connection, type ProviderRule } from "./model-provider";

it("旧配置回退到自定义连接，单凭协议和地址不能取得账户凭据", () => {
  const legacy = read_model_connection({ protocol: "unknown" });
  expect(legacy).toMatchObject({
    provider: "custom",
    auth: "key",
    protocol: "openai-completions",
  });
  const proxy = read_model_connection({
    protocol: "openai-responses",
    api_url: "https://api.openai.com/v1",
  });
  expect(proxy.auth).toBe("key");
  const rule = {
    provider_id: "openai",
    auth: "key",
    protocol: "openai-responses",
    urls: { "openai-responses": "https://api.openai.com/v1" },
    api_key: "no_key_required",
  } as unknown as ProviderRule;
  expect(read_model_connection({ api_url: "   " }, rule).api_url).toBe("https://api.openai.com/v1");

  const acp_rule = {
    provider_id: "antigravity",
    auth: "agyacp",
    protocol: "antigravity-acp",
    urls: { "antigravity-acp": "no_url_required" },
    api_key: "no_key_required",
  } as unknown as ProviderRule;
  expect(
    read_model_connection({ api_url: "https://dirty.test", api_key: "dirty" }, acp_rule),
  ).toMatchObject({
    api_url: "no_url_required",
    api_key: "no_key_required",
  });
});
