import { expect, it } from "vitest";
import { get_model_access, read_model_connection } from "./model-provider";

it("旧配置回退到自定义连接，单凭协议和地址不能取得账户凭据", () => {
  const legacy = read_model_connection({ protocol: "unknown" });
  expect(legacy).toMatchObject({ provider: "custom", protocol: "openai-completions" });
  const proxy = read_model_connection({ protocol: "siwc", api_url: "https://api.openai.com/v1" });
  expect(get_model_access(proxy)).toBe("api_key");
});
