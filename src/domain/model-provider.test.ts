import { expect, it } from "vitest";
import { read_model_connection, resolve_model_auth_mode } from "./model-provider";

it("旧配置回退到自定义连接，单凭协议和地址不能取得账户凭据", () => {
  const legacy = read_model_connection({ protocol: "unknown" });
  expect(legacy).toMatchObject({
    provider: "custom",
    auth: "api_key",
    protocol: "openai-completions",
  });
  const proxy = read_model_connection({
    protocol: "openai-responses",
    api_url: "https://api.openai.com/v1",
  });
  expect(resolve_model_auth_mode(proxy)).toBe("api_key");
});
