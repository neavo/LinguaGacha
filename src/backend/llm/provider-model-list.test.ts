import { afterEach, describe, expect, it, vi } from "vitest";

import { list_available_models, type ProviderModelListConnection } from "./provider-model-list";

function conn(overrides: Partial<ProviderModelListConnection> = {}): ProviderModelListConnection {
  return { auth: "key", protocol: "openai-completions", api_key: "", ...overrides };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("provider-model-list", () => {
  it("解析 ChatGPT、OpenAI、Anthropic 与分页 Google 模型列表并附带协议认证头", async () => {
    // ChatGPT OAuth 保留服务端顺序并过滤 hidden
    const gpt_fetch = vi.fn(async () =>
      Response.json({
        models: [
          { slug: "model-z", display_name: "First", visibility: "list" },
          { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
          { slug: "model-a", display_name: "Second", visibility: "list" },
        ],
      }),
    );
    vi.stubGlobal("fetch", gpt_fetch);
    const resolve = vi.fn(async () => ({ apiKey: "oauth-token" }));
    await expect(
      list_available_models(
        conn({ auth: "siwc", protocol: "openai-responses" }),
        "https://api.openai.com/v1",
        {
          bind: () => "session",
          resolve,
        },
      ),
    ).resolves.toEqual([
      { id: "model-z", name: "First" },
      { id: "model-a", name: "Second" },
    ]);
    expect(gpt_fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.openai.com/v1/models",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer oauth-token" }),
      }),
    );

    // OpenAI / Anthropic 过滤无效项并字典序排序
    for (const [protocol, url, expected_url, expected_header] of [
      [
        "openai-completions",
        "https://api.example/v1",
        "https://api.example/v1/models",
        { authorization: "Bearer k" },
      ],
      [
        "openai-responses",
        "https://api.example/v1",
        "https://api.example/v1/models",
        { authorization: "Bearer k" },
      ],
      [
        "anthropic-messages",
        "https://proxy.example",
        "https://proxy.example/v1/models",
        { "anthropic-version": "2023-06-01", "x-api-key": "k" },
      ],
    ] as const) {
      const f = vi.fn(async () =>
        Response.json({ data: [{ id: "m-z" }, { id: "" }, { name: "skip" }, { id: "m-a" }] }),
      );
      vi.stubGlobal("fetch", f);
      await expect(list_available_models(conn({ protocol, api_key: "k" }), url)).resolves.toEqual([
        { id: "m-a", name: "m-a" },
        { id: "m-z", name: "m-z" },
      ]);
      expect(f).toHaveBeenCalledWith(
        expected_url,
        expect.objectContaining({ headers: expect.objectContaining(expected_header) }),
      );
    }

    // Google 多页聚合排序
    const google_fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          models: [{ name: "models/gemini-z" }, { name: "" }],
          nextPageToken: "page 2",
        }),
      )
      .mockResolvedValueOnce(Response.json({ models: [{ name: "models/gemini-a" }] }));
    vi.stubGlobal("fetch", google_fetch);
    await expect(
      list_available_models(
        conn({ protocol: "google-generative-ai", api_key: "gk" }),
        "https://generativelanguage.googleapis.com/v1beta",
      ),
    ).resolves.toEqual([
      { id: "models/gemini-a", name: "models/gemini-a" },
      { id: "models/gemini-z", name: "models/gemini-z" },
    ]);
    expect(new URL(String(google_fetch.mock.calls[1]?.[0])).searchParams.get("pageToken")).toBe(
      "page 2",
    );
    expect(google_fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ "x-goog-api-key": "gk" });
  });

  it("重复分页令牌与非成功 HTTP 响应均转为 model.provider_failed", async () => {
    const loop_fetch = vi.fn(async () => Response.json({ models: [], nextPageToken: "again" }));
    vi.stubGlobal("fetch", loop_fetch);
    await expect(
      list_available_models(conn({ protocol: "google-generative-ai" }), "https://fixture.example"),
    ).rejects.toMatchObject({ code: "model.provider_failed" });
    expect(loop_fetch).toHaveBeenCalledTimes(2);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unauthorized", { status: 401 })),
    );
    await expect(
      list_available_models(conn({ api_key: "k" }), "https://api.example/v1"),
    ).rejects.toMatchObject({
      code: "model.provider_failed",
      message: "unauthorized",
      public_details: { status: 401 },
    });
  });
});
