import { expect, it } from "vitest";
import { normalize_search_models, resolve_active_search_model } from "./search";
it("搜索配置保留有效顺序，丢弃未知和重复项并补齐缺项，仅已配密钥项生效", () => {
  const models = normalize_search_models([
    { id: "tavily", api_key: " key " },
    { id: "obsolete", api_key: "ignored" },
    { id: "tavily", api_key: "ignored" },
    { id: "exa", api_key: "a\nb" },
  ]);
  expect(models).toEqual([
    { id: "tavily", api_key: "key" },
    ...["exa", "deepseek", "firecrawl", "anysearch"].map((id) => ({
      id,
      api_key: "no_key_required",
    })),
  ]);
  expect(resolve_active_search_model(null, models)).toBeNull();
  expect(resolve_active_search_model("deepseek", models)).toBeNull();
  expect(resolve_active_search_model("tavily", models)).toEqual({ id: "tavily", api_key: "key" });
});
