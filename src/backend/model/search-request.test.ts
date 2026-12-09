import { expect, it, vi } from "vitest";
import { execute_search } from "./search-request";

const model = { id: "deepseek", api_key: "fixture" } as const;
const signal = new AbortController().signal;

it("五类搜索供应商按各自 REST 协议请求，DeepSeek 校验码点上限，HTTP 错误原样保留", async () => {
  for (const [id, url, body] of [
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
  ] as const) {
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
    expect(JSON.parse(fetcher.mock.calls[0]![1]?.body as string)).toEqual(body);
  }

  // DeepSeek 按 Unicode 码点限长 128；HTTP 429 保留响应、网络异常继续抛出
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response("{}"))
    .mockResolvedValueOnce(new Response("quota", { status: 429 }))
    .mockRejectedValueOnce(new Error("network unavailable"));
  vi.stubGlobal("fetch", fetcher);
  await expect(execute_search(model, "😀".repeat(129), signal)).rejects.toThrow("128");
  await execute_search(model, "😀".repeat(128), signal);
  expect(await execute_search(model, "q", signal)).toEqual({
    status: 429,
    contentType: "text/plain;charset=UTF-8",
    body: "quota",
  });
  await expect(execute_search(model, "q", signal)).rejects.toThrow("network unavailable");
});

it.each(["cancel", "timeout"])("读取正文期间响应 %s", async (reason) => {
  const timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  const controller = new AbortController();
  const reading = Promise.withResolvers<void>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init: RequestInit) => ({
      status: 200,
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
          reading.resolve();
        }),
    })),
  );
  const stopped = new Error("stopped");
  const assertion = expect(execute_search(model, "q", controller.signal)).rejects.toBe(stopped);
  await reading.promise;
  try {
    (reason === "timeout" ? timeout : controller).abort(stopped);
    await assertion;
  } finally {
    timer.mockRestore();
  }
});
