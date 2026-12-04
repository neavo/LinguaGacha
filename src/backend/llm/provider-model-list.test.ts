import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelProtocol } from "../../domain/model";
import { list_available_models, type ProviderModelListConnection } from "./provider-model-list";

function make_connection(
  overrides: Partial<ProviderModelListConnection> = {},
): ProviderModelListConnection {
  return {
    auth: "api_key",
    protocol: "openai-completions",
    api_key: "",
    extra_headers: {},
    extra_headers_custom_enable: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("provider-model-list", () => {
  it("ChatGPT 目录保留服务端顺序、显示名和可见范围", async () => {
    const fetch_mock = vi.fn(async () =>
      Response.json({
        models: [
          { slug: "model-z", display_name: "First model", visibility: "list" },
          { slug: "hidden", display_name: "Hidden", visibility: "hidden" },
          { slug: "model-a", display_name: "Second model", visibility: "list" },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch_mock);
    const resolve = vi.fn(async () => ({ apiKey: "oauth-token" }));
    await expect(
      list_available_models(
        make_connection({
          auth: "chatgpt_oauth",
          protocol: "openai-responses",
        }),
        "https://api.openai.com/v1",
        {
          bind: () => "session",
          resolve,
        },
      ),
    ).resolves.toEqual([
      { id: "model-z", name: "First model" },
      { id: "model-a", name: "Second model" },
    ]);
    expect(resolve).toHaveBeenCalledWith("session");
    expect(fetch_mock).toHaveBeenCalledExactlyOnceWith(
      "https://api.openai.com/v1/models",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer oauth-token" }),
      }),
    );

    // ChatGPT 模式拒绝用户通过自定义请求头覆盖保留认证头。
    await expect(
      list_available_models(
        make_connection({
          auth: "chatgpt_oauth",
          protocol: "openai-responses",
          extra_headers: { Authorization: "Bearer custom" },
          extra_headers_custom_enable: true,
        }),
        "https://api.openai.com/v1",
        { bind: () => "session", resolve },
      ),
    ).rejects.toMatchObject({ code: "model.provider_failed" });
  });

  it.each(["openai-completions", "openai-responses"] as const satisfies readonly ModelProtocol[])(
    "%s 模型列表读取 data[].id、排序并附带浏览器 UA",
    async (protocol) => {
      const fetch_mock = vi.fn(async () =>
        Response.json({
          data: [{ id: "model-z" }, { id: "" }, { name: "skip" }, { id: "model-a" }],
        }),
      );
      vi.stubGlobal("fetch", fetch_mock);
      await expect(
        list_available_models(
          make_connection({
            protocol,
            api_key: "key-a",
            extra_headers: { "X-Trace": "trace-1" },
            extra_headers_custom_enable: true,
          }),
          "https://api.example/v1",
        ),
      ).resolves.toEqual(["model-a", "model-z"].map((id) => ({ id, name: id })));

      expect(fetch_mock).toHaveBeenCalledWith(
        "https://api.example/v1/models",
        expect.objectContaining({
          method: "GET",
          signal: expect.any(AbortSignal),
          headers: expect.objectContaining({
            authorization: "Bearer key-a",
            "User-Agent": expect.any(String),
            "x-trace": "trace-1",
          }),
        }),
      );
    },
  );

  it("Google 模型列表通过 REST 拉取所有页后统一排序", async () => {
    const fetch_mock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          models: [{ name: "models/gemini-z" }, { name: "" }, { displayName: "missing-name" }],
          nextPageToken: "page 2",
        }),
      )
      .mockResolvedValueOnce(Response.json({ models: [{ name: "models/gemini-a" }] }));
    vi.stubGlobal("fetch", fetch_mock);
    await expect(
      list_available_models(
        make_connection({
          protocol: "google-generative-ai",
          api_key: "google-key-a",
          extra_headers: { "X-Trace": "trace-google" },
          extra_headers_custom_enable: true,
        }),
        "https://generativelanguage.googleapis.com/v1beta",
      ),
    ).resolves.toEqual(["models/gemini-a", "models/gemini-z"].map((id) => ({ id, name: id })));

    const first_url = new URL(String(fetch_mock.mock.calls[0]?.[0]));
    const second_url = new URL(String(fetch_mock.mock.calls[1]?.[0]));
    expect(first_url.origin + first_url.pathname).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models",
    );
    expect(second_url.searchParams.get("pageToken")).toBe("page 2");

    for (const [, init] of fetch_mock.mock.calls) {
      expect(init.headers).toMatchObject({
        "x-goog-api-key": "google-key-a",
        "x-trace": "trace-google",
      });
    }
  });

  it("Google 返回重复分页令牌时结束查询并报告供应商错误", async () => {
    const fetch = vi.fn(async () => Response.json({ models: [], nextPageToken: "again" }));
    vi.stubGlobal("fetch", fetch);
    await expect(
      list_available_models(
        make_connection({ protocol: "google-generative-ai" }),
        "https://fixture.example",
      ),
    ).rejects.toMatchObject({ code: "model.provider_failed" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("Anthropic 模型列表排序并使用供应商请求头", async () => {
    const fetch_mock = vi.fn(async () =>
      Response.json({ data: [{ id: "claude-z" }, { id: "claude-a" }] }),
    );
    vi.stubGlobal("fetch", fetch_mock);
    await expect(
      list_available_models(
        make_connection({ protocol: "anthropic-messages", api_key: "anthropic-key" }),
        "https://proxy.example",
      ),
    ).resolves.toEqual(["claude-a", "claude-z"].map((id) => ({ id, name: id })));

    expect(fetch_mock).toHaveBeenCalledWith(
      "https://proxy.example/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({
          "User-Agent": expect.any(String),
          "anthropic-version": "2023-06-01",
          "x-api-key": "anthropic-key",
        }),
        method: "GET",
      }),
    );
  });

  it("远端列表非成功响应转换为模型供应商错误并保留 HTTP 状态", async () => {
    const fetch_mock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetch_mock);

    await expect(
      list_available_models(
        make_connection({ protocol: "openai-completions", api_key: "openai-key" }),
        "https://api.example/v1",
      ),
    ).rejects.toMatchObject({
      code: "model.provider_failed",
      message: "unauthorized",
      public_details: { status: 401 },
    });
  });
});
