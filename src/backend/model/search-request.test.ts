import { expect, it, vi } from "vitest";
import { execute_search } from "./search-request";
const model = { id: "deepseek", api_key: "fixture" } as const;
const signal = new AbortController().signal;

it.each([
  [
    "deepseek",
    "https://api.deepseek.com/v1/tools/search",
    { query: "q", count: 10, need_content: false },
  ],
  [
    "exa",
    "https://api.exa.ai/search",
    { query: "q", numResults: 10, type: "auto", contents: { highlights: true } },
  ],
  ["tavily", "https://api.tavily.com/search", { query: "q", max_results: 10 }],
  [
    "firecrawl",
    "https://api.firecrawl.dev/v2/search",
    { query: "q", limit: 10, sources: [{ type: "web" }] },
  ],
  ["anysearch", "https://api.anysearch.com/v1/search", { query: "q", max_results: 10 }],
] as const)("%s 使用该供应商的 REST 协议发送请求", async (id, url, body) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("result"));
  vi.stubGlobal("fetch", fetcher);
  await execute_search({ id, api_key: "fixture" }, "q", signal);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    url,
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(id === "exa" ? { "x-api-key": "fixture" } : { Authorization: "Bearer fixture" }),
      },
    }),
  );
  const raw_body = fetcher.mock.calls[0]![1]?.body;
  expect.assert(typeof raw_body === "string");
  expect(JSON.parse(raw_body)).toEqual(body);
});

it("HTTP 错误保留响应且不自动换源，网络失败继续抛出", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response("quota", { status: 429 }))
    .mockRejectedValueOnce(new Error("network unavailable"));
  vi.stubGlobal("fetch", fetcher);
  expect(await execute_search(model, "q", signal)).toEqual({
    status: 429,
    contentType: "text/plain;charset=UTF-8",
    body: "quota",
  });
  expect(fetcher).toHaveBeenCalledOnce();
  await expect(execute_search(model, "q", signal)).rejects.toThrow("network unavailable");
});

it("DeepSeek 按 Unicode 码点限制查询", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  await expect(execute_search(model, "😀".repeat(129), signal)).rejects.toThrow("128");
  expect(fetcher).not.toHaveBeenCalled();
  await execute_search(model, "😀".repeat(128), signal);
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each(["cancel", "timeout"])("读取正文期间响应 %s", async (reason) => {
  const timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  const controller = new AbortController();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init: RequestInit) => ({
      status: 200,
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
          started();
        }),
    })),
  );
  const stopped = new Error("stopped");
  const pending = execute_search(model, "q", controller.signal);
  const assertion = expect(pending).rejects.toBe(stopped);
  await reading;
  try {
    (reason === "timeout" ? timeout : controller).abort(stopped);
    await assertion;
  } finally {
    timer.mockRestore();
  }
});
