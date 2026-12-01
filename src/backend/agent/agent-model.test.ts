import { normalizeContext, type ProviderStreams } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { Model, type ModelProtocol } from "../../domain/model";
import { resolve_model_capability } from "../llm/model-capability";
import { create_pi_model_index, type PiCatalogModel } from "../llm/pi-model-index";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import {
  register_agent_model,
  resolve_agent_batch_model,
  resolve_agent_model,
} from "./agent-model";

const catalog = create_pi_model_catalog_fixture();
const empty_catalog = create_pi_model_catalog_fixture([]);

const api_mocks = vi.hoisted(() => ({
  streamSimple: vi.fn<ProviderStreams["streamSimple"]>(() => ({}) as never),
}));

vi.mock("@earendil-works/pi-ai/api/openai-completions.lazy", () => ({
  openAICompletionsApi: () => ({ streamSimple: api_mocks.streamSimple }),
}));

vi.mock("@earendil-works/pi-ai/api/openai-responses.lazy", () => ({
  openAIResponsesApi: () => ({ streamSimple: api_mocks.streamSimple }),
}));

const TEST_USER_AGENT = "LinguaGacha/Test";
const TEST_REQUEST_IDENTITY = { user_agent: TEST_USER_AGENT };

describe("Agent 批量模型", () => {
  it("Vertex 资源可注册并由 Agent 的真实适配器发送", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("google-generative-ai", {
        provider: "google-vertex",
        protocol: "google-vertex",
        api_url: "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
        model_id: "gemini-fixture",
        api_key: "first-key",
      }),
      TEST_REQUEST_IDENTITY,
      empty_catalog,
    );
    const resource = "projects/demo/locations/global/publishers/google/models/gemini-fixture";
    expect(resolved.model).toMatchObject({
      id: "gemini-fixture",
      api: "google-vertex",
      baseUrl: "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
    });
    expect(resolved.model_config.model_id).toBe("gemini-fixture");
    const original_fetch = globalThis.fetch;
    const process_fetch = vi.fn<typeof fetch>(async () =>
      Response.json({ error: { message: "fixture unavailable" } }, { status: 403 }),
    );
    globalThis.fetch = process_fetch;
    try {
      const result = await runtime
        .streamSimple(
          resolved.model,
          { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
          { maxRetries: 0 },
        )
        .result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("fixture unavailable");
      const request = new Request(...process_fetch.mock.calls[0]!);
      expect(request.url).toBe(
        `https://aiplatform.googleapis.com/v1/${resource}:streamGenerateContent?alt=sse`,
      );
      expect(request.headers.get("x-goog-api-key")).toBe("first-key");
    } finally {
      globalThis.fetch = original_fetch;
    }
  });
  const catalog_model = (off: boolean): PiCatalogModel => ({
    id: "fixture-model",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://example.test/v1",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 16_000,
    thinkingLevelMap: {
      off: off ? "none" : null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
  });
  const create_agent_model = (level: string) =>
    Model.from_json(
      { protocol: "openai-responses", model_id: "fixture-model", thinking: { level } },
      "active",
    );

  it.each([
    { current: "HIGH", off: true, downgrade: true, expected: "OFF" },
    { current: "HIGH", off: false, downgrade: true, expected: "LOW" },
    { current: "HIGH", off: true, downgrade: false, expected: "HIGH" },
  ])(
    "降级 $downgrade：$current → $expected（支持关闭 $off）",
    ({ current, off, downgrade, expected }) => {
      const agent_model = create_agent_model(current);
      const config = {
        model_selection: { agent_batch_translation: null },
        models: [agent_model.to_json()],
      };
      const original = structuredClone(config);
      const index = create_pi_model_index([catalog_model(off)]);

      const result = resolve_agent_batch_model(config, agent_model, "agent", index, downgrade);
      expect(result.to_json()).toEqual({
        ...agent_model.to_json(),
        thinking: { level: expected },
      });
      expect(agent_model.thinking.level).toBe(current);
      expect(config).toEqual(original);
    },
  );

  it.each(["batch_translation", "media"] as const)(
    "%s 缺少能力时沿用配置，固定选择使用保存配置",
    (usage) => {
      const agent_model = Model.from_json(
        { model_id: "fixture-model", thinking: { level: "LOW" } },
        "a",
      );
      const config = {
        model_selection: {
          agent: "b",
          agent_batch_translation: null as string | null,
          agent_media: null as string | null,
        },
        models: [{ ...agent_model.to_json(), thinking: { level: "HIGH" } }],
      };
      const index = create_pi_model_index([
        {
          id: "fixture-model",
          api: "openai-completions",
          provider: "openai",
          baseUrl: "https://example.test/v1",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 16_000,
        },
      ]);
      expect(
        resolve_agent_batch_model(config, agent_model, usage, empty_catalog.read(), true),
      ).toEqual(agent_model);
      config.model_selection[usage === "media" ? "agent_media" : "agent_batch_translation"] = "a";
      const fixed = resolve_agent_batch_model(config, agent_model, usage, index, true);
      expect(fixed.thinking.level).toBe("OFF");
      expect(
        resolve_agent_batch_model(config, agent_model, usage, index, false).thinking.level,
      ).toBe("HIGH");
      config.model_selection[usage === "media" ? "agent_media" : "agent_batch_translation"] =
        "missing";
      expect(() =>
        resolve_agent_batch_model(config, agent_model, usage, empty_catalog.read(), true),
      ).toThrow(expect.objectContaining({ code: "model.not_found" }));
    },
  );
});

beforeEach(() => {
  api_mocks.streamSimple.mockClear();
});

describe("Agent 模型注册", () => {
  it("Mistral Chat 解码思考和工具调用，并用相同调用 ID 发送工具结果", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", {
        provider: "mistral",
        protocol: "mistral-conversations",
        api_url: "https://api.mistral.ai/v1",
        model_id: "deepseek-v4-1-flash-1017",
        request: {
          extra_body_custom_enable: true,
          extra_body: { max_tokens: 1024, reasoning_effort: "low" },
        },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    const thinking = { type: "thinking", thinking: [{ type: "text", text: "先查资料" }] };
    const call_id = "Abcd12345";
    const choices = [
      { delta: { content: [thinking] }, finish_reason: null },
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: call_id,
              type: "function",
              function: { name: "lookup", arguments: "{}" },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ];
    const events = choices.map((choice) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(events.join("") + "data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
      )
      .mockResolvedValueOnce(Response.json({}, { status: 400 }));
    const user = { role: "user" as const, content: "查资料", timestamp: 0 };
    const options = { fetch, reasoning: "max" as const, maxRetries: 0 }; // 用冲突档位验证扩展优先级。
    const first = await runtime
      .streamSimple(resolved.model, { messages: [user] }, options)
      .result();
    expect(first.stopReason).toBe("toolUse");
    expect(first.content).toMatchObject([
      { type: "thinking", thinking: "先查资料" },
      { type: "toolCall", id: call_id, name: "lookup", arguments: {} },
    ]);
    await runtime
      .streamSimple(
        resolved.model,
        {
          messages: [
            user,
            first,
            {
              role: "toolResult",
              toolCallId: call_id,
              toolName: "lookup",
              content: [{ type: "text", text: "资料" }],
              isError: false,
              timestamp: 1,
            },
          ],
        },
        options,
      )
      .result();
    const request = new Request(...fetch.mock.calls[1]!);
    expect(request.url).toBe("https://api.mistral.ai/v1/chat/completions");
    const payload = await request.json();
    expect(payload).toMatchObject({
      max_tokens: 1024,
      reasoning_effort: "low",
      messages: [
        { role: "user" },
        { role: "assistant", content: [thinking], tool_calls: [{ id: call_id }] },
        { role: "tool", tool_call_id: call_id },
      ],
    });
    expect(payload).not.toHaveProperty("store");
  });

  it("豆包 Responses 在实际 SDK 请求中清理自动摘要并保留思考等级", async () => {
    const { openAIResponsesApi } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/api/openai-responses.lazy")
    >("@earendil-works/pi-ai/api/openai-responses.lazy");
    api_mocks.streamSimple.mockImplementationOnce(openAIResponsesApi().streamSimple);
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", {
        provider: "volcengine",
        model_id: "doubao-seed-2-1-lite-260915",
        thinking: { level: "LOW" },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    let payload: unknown;
    await runtime
      .streamSimple(
        resolved.model,
        { messages: [{ role: "user", content: "test", timestamp: 0 }] },
        {
          reasoning: "low",
          maxRetries: 0,
          fetch: async (input, init) => {
            payload = await new Request(input, init).json();
            return Response.json({ error: { message: "fake upstream" } }, { status: 400 });
          },
        },
      )
      .result();
    expect(payload).toHaveProperty("reasoning.effort", "low");
    expect(payload).not.toHaveProperty("reasoning.summary");
    expect(payload).toHaveProperty("include", ["reasoning.encrypted_content"]);
  });

  it.each([
    [429, "subscription_sharing_usage_limit_exceeded", false],
    [503, "subscription_sharing_usage_unavailable", true],
    [403, "subscription_sharing_user_not_eligible", false],
  ] as const)("ChatGPT %s/%s 将恢复语义传入 Agent 重试边界", async (status, code, retryable) => {
    const { openAIResponsesApi } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/api/openai-responses.lazy")
    >("@earendil-works/pi-ai/api/openai-responses.lazy");
    api_mocks.streamSimple.mockImplementationOnce(openAIResponsesApi().streamSimple);
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", {
        provider: "chatgpt",
        api_url: "https://api.openai.com/v1",
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
      { bind: () => "session", resolve: async () => ({ apiKey: "token" }) },
    );
    const message = await runtime
      .streamSimple(
        resolved.model,
        { messages: [{ role: "user", content: "test", timestamp: 0 }] },
        {
          fetch: async () =>
            Response.json({ error: { code, message: "provider message" } }, { status }),
          maxRetries: 0,
        },
      )
      .result();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain(code);
    expect(message.errorMessage).toContain("provider message");
    expect(isRetryableAssistantError(message)).toBe(retryable);
  });
  it("OAuth 每次请求覆盖 SDK 旧凭据，工具声明使用 namespace 且返回后继续保留", async () => {
    const { openAIResponsesApi } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/api/openai-responses.lazy")
    >("@earendil-works/pi-ai/api/openai-responses.lazy");
    api_mocks.streamSimple
      .mockImplementationOnce(openAIResponsesApi().streamSimple)
      .mockImplementationOnce(openAIResponsesApi().streamSimple);
    const runtime = createModels();
    let token = "current-token";
    const resolve = vi.fn(async () => ({ apiKey: token }));
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", {
        provider: "chatgpt",
        api_url: "https://api.openai.com/v1",
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
      { bind: () => "bound-session", resolve },
    );
    const bodies: Record<string, unknown>[] = [];
    const headers: Headers[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      headers.push(request.headers);
      bodies.push((await request.json()) as Record<string, unknown>);
      const call = {
        type: "function_call",
        id: "fc_call",
        call_id: "call",
        name: "translate",
        namespace: "linguagacha",
        arguments: "{}",
        status: "completed",
      };
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item: call },
        {
          type: "response.completed",
          response: {
            id: "resp_one",
            status: "completed",
            output: [call],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const user = { role: "user" as const, content: "translate", timestamp: 0 };
    const first = await runtime
      .streamSimple(
        resolved.model,
        {
          messages: [user],
          tools: [
            {
              name: "translate",
              description: "Translate",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        { fetch, apiKey: "stale-sdk-token", maxRetries: 0 },
      )
      .result();
    expect(first.stopReason).toBe("toolUse");
    expect(first.content[0]).toMatchObject({
      type: "toolCall",
      namespace: "linguagacha",
      name: "translate",
    });
    expect(bodies[0]?.["tools"]).toMatchObject([
      {
        type: "namespace",
        name: "linguagacha",
        description: expect.stringMatching(/\S/),
        tools: [{ type: "function", name: "translate" }],
      },
    ]);
    token = "refreshed-token";
    const call_id = first.content[0]?.type === "toolCall" ? first.content[0].id : "";
    await runtime
      .streamSimple(
        resolved.model,
        {
          messages: [
            user,
            first,
            {
              role: "toolResult",
              toolCallId: call_id,
              toolName: "translate",
              content: [{ type: "text", text: "translated" }],
              isError: false,
              timestamp: 1,
            },
          ],
        },
        { fetch, apiKey: "stale-sdk-token", maxRetries: 0 },
      )
      .result();
    expect(headers.map((header) => header.get("authorization"))).toEqual([
      "Bearer current-token",
      "Bearer refreshed-token",
    ]);
    expect(bodies[1]?.["input"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "function_call", namespace: "linguagacha" }),
      ]),
    );
    expect(resolve.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  it("真实 MutableModels 与 adapter 最终发送 SDK 供应商身份", async () => {
    const { openAICompletionsApi } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/api/openai-completions.lazy")
    >("@earendil-works/pi-ai/api/openai-completions.lazy");
    api_mocks.streamSimple.mockImplementationOnce(openAICompletionsApi().streamSimple);
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", {
        provider: "opencode-go",
        api_url: "https://proxy.example/v1",
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ error: { message: "fake upstream" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    await runtime
      .streamSimple(
        resolved.model,
        { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
        {
          fetch,
          maxRetries: 0,
          // 请求身份由 SDK 当前分支决定，模型注册阶段不能冻结它。
          sessionId: "sdk-summary",
          transformHeaders: () => ({ "x-opencode-session": "sdk-summary", "User-Agent": "pi" }),
        },
      )
      .result();
    expect(fetch).toHaveBeenCalledOnce();
    const headers = new Request(...fetch.mock.calls[0]!).headers;
    expect(headers.get("x-opencode-session")).toBe("sdk-summary");
    expect(headers.get("user-agent")).toBe(TEST_USER_AGENT);
  });

  it("将统一解析的 Agent 自动容量注册到运行时", async () => {
    const runtime = createModels();
    const config = { protocol: "openai-responses", model_id: "deepseek-flash" };
    const { agent_limits } = resolve_model_capability(
      Model.from_json(config, "active"),
      catalog.read(),
    );
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", config),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    expect(resolved.model).toMatchObject({
      id: "deepseek-flash",
      contextWindow: agent_limits.context_window,
      maxTokens: agent_limits.max_output_tokens,
    });
  });

  it.each(["openai-completions", "openai-responses"] as const)(
    "%s Agent 注册并转交关闭思考的模型映射",
    async (protocol) => {
      const runtime = createModels();
      const resolved = register_agent_model(
        runtime,
        build_config(protocol, { model_id: "doubao-seed-evolving" }),
        TEST_REQUEST_IDENTITY,
        catalog,
      );
      expect(resolved.thinkingLevel).toBe("off");
      expect(resolved.model_config.thinking.level).toBe("OFF");
      const provider = runtime.getProvider(resolved.model.provider);
      if (provider?.streamSimple === undefined) throw new Error("Agent 缺少 provider streamSimple");
      // Agent core 关闭思考时省略 reasoning；注册结果须将 off 映射交给共享适配器。
      void provider.streamSimple(resolved.model, normalizeContext({ messages: [] }));
      expect(api_mocks.streamSimple.mock.calls.at(-1)?.[0]).toMatchObject({
        thinkingLevelMap: { off: "minimal" },
      });
    },
  );

  it("注册统一模型事实，并在 streamSimple 强制 LinguaGacha 请求策略", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", {
        api_key: " secret-1 ",
        model_id: "kimi-k3",
        request: {
          extra_headers_custom_enable: true,
          extra_headers: { "X-Test": "yes", "X-Number": 7 },
          extra_body_custom_enable: true,
          extra_body: { max_tokens: 123, reasoning_effort: "high" },
        },
        thinking: { level: "OFF" },
        generation: {
          temperature_custom_enable: true,
          temperature: 0.2,
          top_p_custom_enable: true,
          top_p: 0.8,
        },
        threshold: { input_token_limit: 4096, output_token_limit: 1024 },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model).toMatchObject({
      id: "kimi-k3",
      name: "Test",
      reasoning: true,
    });
    const provider_config = runtime.getProvider(resolved.model.provider);
    expect(runtime.getModels(resolved.model.provider)).toEqual([
      expect.objectContaining({ id: "kimi-k3", api: "openai-completions" }),
    ]);
    expect(await runtime.getAuth(resolved.model)).toMatchObject({
      auth: {
        apiKey: "secret-1",
      },
    });
    if (provider_config?.streamSimple === undefined) {
      throw new Error("Agent 缺少 provider streamSimple");
    }

    const signal = new AbortController().signal;
    const context = normalizeContext({ messages: [] });
    void provider_config.streamSimple(resolved.model, context, {
      signal,
      reasoning: "high",
      timeoutMs: 5_000,
      maxRetries: 3,
      maxRetryDelayMs: 6_000,
      headers: { "X-SDK-Injected": "yes" },
    });

    const options = api_mocks.streamSimple.mock.calls.at(-1)?.[2];
    expect(options).toMatchObject({
      signal,
      reasoning: "high",
      timeoutMs: 5_000,
      maxRetries: 3,
      maxRetryDelayMs: 6_000,
      apiKey: "secret-1",
      headers: {
        "User-Agent": TEST_USER_AGENT,
        "x-test": "yes",
        "x-number": "7",
      },
    });
    expect(options?.headers).not.toHaveProperty("X-SDK-Injected");
    expect(options).not.toHaveProperty("temperature");
    if (options?.onPayload === undefined) throw new Error("Agent 缺少 provider payload hook");
    const payload = await options.onPayload(
      { messages: [], reasoning_effort: "medium" },
      resolved.model,
    );
    expect(payload).toMatchObject({ max_tokens: 123, reasoning_effort: "high" });
  });

  it("同一运行时重新注册模型时采用最新容量", async () => {
    const runtime = createModels();
    register_agent_model(
      runtime,
      build_config("openai-completions"),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", {
        agent: { context_window: 400_000, max_output_tokens: 50_000 },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model).toMatchObject({ contextWindow: 400_000, maxTokens: 50_000 });
  });

  it("GPT Responses 注册模型明确支持的思考等级", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", {
        model_id: "gpt-5.5",
        thinking: { level: "XHIGH" },
        request: {
          extra_headers_custom_enable: false,
          extra_body_custom_enable: true,
          extra_body: { custom_flag: true },
        },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model).toMatchObject({
      api: "openai-responses",
      reasoning: true,
    });
    expect(resolved.thinkingLevel).toBe("xhigh");
    expect(resolved.model_config).toMatchObject({
      id: "active",
      model_id: "gpt-5.5",
      thinking: { level: "XHIGH" },
    });
    const provider_config = runtime.getProvider(resolved.model.provider);
    if (provider_config?.streamSimple === undefined) {
      throw new Error("Agent 缺少 Responses streamSimple");
    }
    void provider_config.streamSimple(resolved.model, normalizeContext({ messages: [] }), {
      reasoning: "xhigh",
    });
    const options = api_mocks.streamSimple.mock.calls.at(-1)?.[2];
    expect(options).toMatchObject({ reasoning: "xhigh" });
    if (options?.onPayload === undefined) throw new Error("Agent 缺少 Responses payload hook");
    expect(
      options.onPayload(
        {
          input: [
            { role: "system", content: "系统约束" },
            { role: "user", content: "用户输入" },
          ],
          reasoning: { effort: "xhigh", summary: "auto" },
          store: false,
        },
        resolved.model,
      ),
    ).toEqual({
      input: [
        { role: "developer", content: "系统约束" },
        { role: "user", content: "用户输入" },
      ],
      reasoning: { effort: "xhigh", summary: "auto" },
      store: false,
      custom_flag: true,
    });
  });

  it("Responses 未收录模型不启用 reasoning", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-responses", {
        model_id: "custom-reasoning-model",
        thinking: { level: "HIGH" },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model.reasoning).toBe(false);
  });

  it("未知模型不猜测思考能力，禁用的扩展配置也不进入 Agent", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", {
        model_id: "unknown-model",
        thinking: { level: "HIGH" },
        request: {
          extra_headers_custom_enable: false,
          extra_headers: { "X-Disabled": "no" },
          extra_body_custom_enable: false,
          extra_body: { custom_flag: true },
        },
      }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model.reasoning).toBe(false);
    expect(resolved.thinkingLevel).toBe("off");
    const provider_config = runtime.getProvider(resolved.model.provider);
    if (provider_config?.streamSimple === undefined) {
      throw new Error("Agent 缺少 provider streamSimple");
    }
    void provider_config.streamSimple(resolved.model, normalizeContext({ messages: [] }));
    const options = api_mocks.streamSimple.mock.calls.at(-1)?.[2];
    expect(options?.headers).toEqual({ "User-Agent": TEST_USER_AGENT });
    if (options?.onPayload === undefined) throw new Error("Agent 缺少 provider payload hook");
    expect(await options.onPayload({ messages: [] }, resolved.model)).toEqual({ messages: [] });
  });

  it("Agent 使用统一 policy 归一后的模型 URL", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("sakura", { provider: "sakura" }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );

    expect(resolved.model).toMatchObject({
      api: "openai-completions",
      provider: "openai-compatible",
      baseUrl: "https://example.test/v1",
    });
  });

  it("Agent 只读取 agent 用途选择", async () => {
    const config = build_config("openai-completions");
    const models = config["models"];
    if (!Array.isArray(models)) throw new Error("测试配置缺少模型");
    config["models"] = [
      {
        id: "task-model",
        protocol: "openai-completions",
        api_url: "https://task.example/v1",
        api_key: "task-key",
        model_id: "task-only",
      },
      ...models,
    ];
    const runtime = createModels();

    expect(register_agent_model(runtime, config, TEST_REQUEST_IDENTITY, catalog).model.id).toBe(
      "test-model",
    );
  });
  it("Agent 保留产品等级，并在保持默认时清除公共载荷中的自动控制", async () => {
    const runtime = createModels();
    const resolved = register_agent_model(
      runtime,
      build_config("openai-completions", { thinking: { level: "DEFAULT" } }),
      TEST_REQUEST_IDENTITY,
      catalog,
    );
    expect(resolved.model_config.thinking.level).toBe("DEFAULT");
    const provider = runtime.getProvider(resolved.model.provider);
    if (provider?.streamSimple === undefined) throw new Error("Agent 缺少 streamSimple");
    void provider.streamSimple(resolved.model, normalizeContext({ messages: [] }), {
      reasoning: "high",
    });
    const options = api_mocks.streamSimple.mock.calls.at(-1)?.[2];
    if (options?.onPayload === undefined) throw new Error("Agent 缺少 onPayload");
    expect(
      await options.onPayload({ messages: [], reasoning: { effort: "high" } }, resolved.model),
    ).toEqual({ messages: [] });
  });
});

/** 构造只包含 Agent 模型解析所需字段的设置快照。 */
function build_config(protocol: ModelProtocol, overrides: JsonRecord = {}): JsonRecord {
  return {
    model_selection: { translation: "translation", agent: "active" },
    models: [
      {
        id: "active",
        name: "Test",
        protocol,
        api_url: "https://example.test/v1/chat/completions/",
        api_key: "secret",
        model_id: "test-model",
        request: {
          extra_body_custom_enable: false,
          extra_headers_custom_enable: false,
        },
        thinking: { level: "OFF" },
        generation: {},
        threshold: { input_token_limit: 4096, output_token_limit: 1024 },
        ...overrides,
      },
    ],
  };
}

it("音视频跟随生效模型，固定选择独立解析且副本不污染设置", () => {
  const active = Model.from_json({ model_id: "active-version", thinking: { level: "HIGH" } }, "a");
  const config = {
    model_selection: {
      agent: "b",
      agent_batch_translation: "b",
      agent_media: null as string | null,
    },
    models: [
      {
        id: "c",
        model_id: "media-version",
        thinking: { level: "HIGH" },
        request: { extra_body: { metadata: { tag: "original" } } },
      },
    ],
  };
  const following = resolve_agent_model(config, active, "media");
  expect(following!.model_id).toBe("active-version");
  following!.thinking.level = "OFF";
  expect(active.thinking.level).toBe("HIGH");
  config.model_selection.agent_media = "c";
  const media = resolve_agent_model(config, active, "media");
  expect(media!.model_id).toBe("media-version");
  expect(media!.thinking.level).toBe("HIGH");
  (media!.request.extra_body["metadata"] as JsonRecord)["tag"] = "changed";
  expect(config.models[0]!.request.extra_body.metadata.tag).toBe("original");
  config.model_selection.agent_media = "missing";
  expect(resolve_agent_model(config, active, "media")).toBeNull();
});

it("主控采用生效配置，同 ID 固定用途采用保存值", () => {
  const active = Model.from_json({ name: "生效", model_id: "active", api_key: "secret" }, "a");
  const config = {
    model_selection: { agent: "b", agent_batch_translation: "a", agent_media: "missing" },
    models: [
      {
        id: "a",
        name: "保存",
        model_id: "saved",
        protocol: "openai-responses",
        api_key: "private",
      },
    ],
  };
  expect(resolve_agent_model(config, active, "agent")!.model_id).toBe("active");
  expect(resolve_agent_model(config, active, "batch_translation")!.model_id).toBe("saved");
});
