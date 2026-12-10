import { expect, it, vi } from "vitest";

import { NO_KEY_REQUIRED } from "../../../domain/model";
import { create_search_port, execute_search_request } from "./request";

const signal = new AbortController().signal;

it("搜索端口固定本次执行的供应商与密钥；未设置或缺少有效密钥时返回 undefined 且忽略同名 LLM 密钥", async () => {
  const entry = { id: "exa", api_key: "first" };
  const selection = { agent_search: "exa" };
  const search = create_search_port({ model_selection: selection, search_models: [entry] });
  expect(search).toBeDefined();
  entry.api_key = "second";
  selection.agent_search = "deepseek";
  const fetcher = vi.fn().mockResolvedValue(new Response("result"));
  vi.stubGlobal("fetch", fetcher);
  await search!({ query: "q" }, signal);
  expect(fetcher).toHaveBeenCalledWith(
    "https://api.exa.ai/search",
    expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "first" }) }),
  );

  fetcher.mockClear();
  expect(
    create_search_port({ search_models: [{ id: "deepseek", api_key: "fixture" }] }),
  ).toBeUndefined();
  for (const api_key of ["", NO_KEY_REQUIRED]) {
    const missing = create_search_port({
      model_selection: { agent_search: "deepseek" },
      models: [{ provider: "deepseek", api_key: "llm-key" }],
      search_models: [{ id: "deepseek", api_key }],
    });
    expect(missing).toBeUndefined();
    await expect(
      execute_search_request({ kind: "search", query: "q" }, signal, missing),
    ).rejects.toThrow("Workspace search unavailable");
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("宿主拒绝无效查询和脚本指定的供应商或 URL", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const search = create_search_port({
    model_selection: { agent_search: "deepseek" },
    search_models: [{ id: "deepseek", api_key: "fixture" }],
  });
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
