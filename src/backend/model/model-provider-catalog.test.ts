import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ModelProviderCatalog } from "./model-provider-catalog";

const rule = {
  order: 1,
  provider_id: "custom",
  provider_id_pi: "",
  name: " Fixture ",
  name_zh: "",
  group: "llm_user",
  auth: "key",
  thinking: { level: "MEDIUM" },
  threshold: { input_token_limit: 768, output_token_limit: 0, concurrency_limit: 0, rpm_limit: 0 },
  api_key: "fixture",
  model_id: "",
  protocol: "openai-completions",
  urls: { "openai-completions": "https://api.example.com/v1" },
};

it("按顺序与显式身份读取有效供应商，单个损坏或重复资源只影响自身", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-providers-"));
  const dir = temp.path;
  for (const [file, value] of Object.entries({
    custom: rule,
    "01-beta": { ...rule, provider_id: "beta", provider_id_pi: "openai" },
    "02-beta-dup": { ...rule, provider_id: "beta", name: "Duplicate" },
    alpha: { ...rule, provider_id: "alpha", order: 0 },
    empty_key: { ...rule, provider_id: "empty", api_key: " " },
    empty_url: { ...rule, provider_id: "empty-url", urls: { "openai-completions": " " } },
    siwc_empty_key: { ...rule, provider_id: "chatgpt-bad", auth: "siwc", api_key: "" },
    acp_empty_url: {
      ...rule,
      provider_id: "acp-bad",
      auth: "agyacp",
      protocol: "antigravity-acp",
      urls: { "antigravity-acp": "" },
    },
    missing_auth: { ...rule, provider_id: "missing-auth", auth: undefined },
    missing_threshold: { ...rule, provider_id: "missing-threshold", threshold: undefined },
    unknown: { ...rule, provider_id: "unknown", urls: { ...rule.urls, unknown: "" } },
  }))
    fs.writeFileSync(path.join(dir, file + ".json"), JSON.stringify(value));
  fs.writeFileSync(path.join(dir, "broken.json"), "{");
  fs.writeFileSync(path.join(dir, "beta.svg"), '<svg fill="currentColor"/>');
  fs.writeFileSync(path.join(dir, "alpha.svg"), "broken");
  fs.writeFileSync(path.join(dir, "tavily.svg"), "<svg/>");
  fs.writeFileSync(path.join(dir, "orphan.svg"), "<svg/>");
  const valid = { match: { model: [" Model-X ", "Y-*"] }, reasoning: true };
  fs.writeFileSync(
    path.join(dir, "overrides.json"),
    JSON.stringify([
      valid,
      { match: {}, reasoning: true },
      { match: { provider: "test" } },
      { match: { url: "https://example.test/*" }, reasoning: true },
      { match: { protocol: "openai-responses" }, compat: { thinkingFormat: "deepseek" } },
    ]),
  );
  const warning = vi.fn();
  const catalog = new ModelProviderCatalog(temp.path, { warning });
  expect(catalog.list().map((entry) => entry.provider_id)).toEqual(["alpha", "beta", "custom"]);
  expect(catalog.get("beta")).toMatchObject({
    provider_id: "beta",
    provider_id_pi: "openai",
    name: "Fixture",
    icon: { monochrome: true, data_url: expect.stringMatching(/^data:image\/svg\+xml;base64,/u) },
  });
  expect(catalog.get("alpha")?.icon).toBeNull();
  expect(catalog.resolve("missing").provider_id).toBe("custom");
  expect(catalog.overrides).toEqual([valid]);
  expect(catalog.get_search_icon("tavily")).toMatchObject({
    monochrome: false,
    data_url: expect.stringMatching(/^data:image\/svg\+xml;base64,/u),
  });
  expect(catalog.get_search_icon("deepseek")).toBeNull();
  expect(warning).toHaveBeenCalledWith(expect.any(String), { context: { name: "orphan.svg" } });
});

it("启动需要有效的自定义供应商，覆盖列表可省略", () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-providers-"));
  const file = path.join(temp.path, "custom.json");
  expect(() => new ModelProviderCatalog(temp.path)).toThrow();
  fs.writeFileSync(file, JSON.stringify({ ...rule, group: "llm_preset" }));
  expect(() => new ModelProviderCatalog(temp.path)).toThrow();
  fs.writeFileSync(file, JSON.stringify(rule));
  expect(new ModelProviderCatalog(temp.path).overrides).toEqual([]);
});

it("随包供应商资源均通过启动校验", () => {
  const warning = vi.fn();
  new ModelProviderCatalog(path.resolve("builtin/providers"), { warning });
  expect(warning.mock.calls).toEqual([]);
});
