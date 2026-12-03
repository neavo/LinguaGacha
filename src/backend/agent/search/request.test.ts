import { NO_KEY_REQUIRED } from "../../../domain/model";
import { expect, it, vi } from "vitest";
import { create_search_port, execute_search_request } from "./request";

const config = { search_models: [{ id: "deepseek", api_key: "fixture" }] };
const signal = new AbortController().signal;

it("搜索端口固定本次执行的供应商与密钥", async () => {
  const entry = { id: "exa", api_key: "first" };
  const selection = { agent_search: "exa" };
  const search = create_search_port({ model_selection: selection, search_models: [entry] });
  entry.api_key = "second";
  selection.agent_search = "deepseek";
  const fetcher = vi.fn().mockResolvedValue(new Response("result"));
  vi.stubGlobal("fetch", fetcher);
  await search({ query: "q" }, signal);
  expect(fetcher).toHaveBeenCalledWith(
    "https://api.exa.ai/search",
    expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "first" }) }),
  );
});

it.each(["", NO_KEY_REQUIRED])("没有搜索密钥时本地拒绝，忽略同名 LLM 的密钥", async (api_key) => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const search = create_search_port({
    models: [{ provider: "deepseek", api_key: "llm-key" }],
    search_models: [{ id: "deepseek", api_key }],
  });
  await expect(search({ query: "q" }, signal)).rejects.toThrow("configured API Key");
  expect(fetcher).not.toHaveBeenCalled();
});

it("宿主拒绝无效查询和脚本指定的供应商", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  const search = create_search_port(config);
  for (const input of [
    { query: " " },
    { query: "q", provider: "exa" },
    { query: "q", url: "https://example.com" },
  ]) {
    await expect(
      execute_search_request({ kind: "search", ...input }, signal, search),
    ).rejects.toThrow("Invalid");
  }
  expect(fetcher).not.toHaveBeenCalled();
});
