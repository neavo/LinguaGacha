import { Type } from "typebox";
import {
  fauxAssistantMessage,
  normalizeContext,
  type Model,
  type ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { describe, expect, it, vi } from "vitest";

import { is_json_record, type JsonRecord } from "../../domain/json";
import { Model as ConfiguredModel } from "../../domain/model";
import { read_model_request_snapshot } from "./llm-request";
import { resolve_one_shot_pi_request, resolve_pi_model } from "./llm-pi";
import { resolve_model_capability } from "./model-capability";
import { read_builtin_pi_models } from "./pi-model-catalog";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";
import { DEFAULT_MODEL_AGENT_CONFIG } from "../../domain/model-agent";
import { build_model_request_url } from "../../domain/model-endpoint";

const catalog = create_pi_model_index(read_builtin_pi_models());
/** 通过内置目录验证能力解析与真实适配器的请求契约。 */
const create_pi_request = (
  snapshot: Parameters<typeof resolve_one_shot_pi_request>[0],
  messages: Parameters<typeof resolve_one_shot_pi_request>[1],
  signal: AbortSignal,
  on_effective_model?: Parameters<typeof resolve_one_shot_pi_request>[4],
) =>
  resolve_one_shot_pi_request(
    snapshot,
    messages,
    signal,
    resolve_model_capability(
      {
        provider: snapshot.provider,
        protocol: snapshot.protocol,
        api_url: snapshot.endpoint.base_url,
        model_id: snapshot.model_id,
        agent: DEFAULT_MODEL_AGENT_CONFIG,
      },
      catalog,
    ),
    on_effective_model,
  );

const TEST_USER_AGENT = "LinguaGacha/Test";
const TEST_REQUEST_IDENTITY = { user_agent: TEST_USER_AGENT, session_id: "test-session" };

describe("pi-ai 请求适配", () => {
  it.each(["openai-completions", "openai-responses"] as const)(
    "%s 官方 Mistral 从目录读取档位并发送对应协议字段",
    async (protocol) => {
      const chat = protocol === "openai-completions";
      for (const [level, effort] of [
        ["DEFAULT", undefined],
        ["OFF", "none"],
        ["MAX", "max"],
      ] as const) {
        const request = resolve_request({
          provider: "mistral",
          protocol: chat ? "mistral-conversations" : protocol,
          api_url: "https://api.mistral.ai/v1",
          model_id: "deepseek-v4-1-flash-1017",
          thinking: { level },
          threshold: { output_token_limit: 0 },
          generation: { top_p: 0.8, top_p_custom_enable: true },
        });
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({}, { status: 400 }),
        );
        await request
          .stream(request.model, request.context, { ...request.options, fetch })
          .result();
        const sent = new Request(...fetch.mock.calls[0]!);
        const payload = await sent.json();
        if (chat) {
          expect(payload.reasoning_effort).toBe(effort);
          if (level === "DEFAULT") {
            expect(payload).toHaveProperty("top_p", 0.8);
            expect(payload).not.toHaveProperty("max_tokens");
            expect(payload).not.toHaveProperty("stream_options");
          }
        } else {
          expect(payload.reasoning).toEqual(effort === undefined ? undefined : { effort });
          expect(payload).not.toHaveProperty("include");
        }
      }
    },
  );

  it.each([
    "gemini-2.5-flash",
    "projects/gemini-4-project/locations/global/publishers/google/models/gemini-2.5-flash",
  ])("Vertex 项目名不影响真实适配器的型号判断：%s", async (model_id) => {
    const configured = create_model({
      provider: "google-vertex",
      protocol: "google-vertex",
      api_url: "https://aiplatform.googleapis.com/v1/projects/gemini-4-project/locations/global",
      model_id,
      thinking: { level: "HIGH" },
    });
    const capability = resolve_model_capability(
      ConfiguredModel.from_json(configured, "fixture"),
      create_pi_model_index([
        {
          id: "gemini-2.5-flash",
          api: "google-vertex",
          provider: "google-vertex",
          baseUrl: "https://aiplatform.googleapis.com/v1",
          reasoning: true,
          contextWindow: 1_000_000,
          maxTokens: 65_536,
        },
      ]),
    );
    const request = resolve_one_shot_pi_request(
      read_model_request_snapshot(configured, TEST_REQUEST_IDENTITY),
      [{ role: "user", content: "ping" }],
      new AbortController().signal,
      capability,
    );
    const payload = await capture_payload(request);
    expect(payload).toHaveProperty("config.thinkingConfig.thinkingBudget", expect.any(Number));
    expect(payload).not.toHaveProperty("config.thinkingConfig.thinkingLevel");
    expect(request.model).toMatchObject({ id: "gemini-2.5-flash", baseUrl: configured["api_url"] });
  });
  it.each([
    ["https://aiplatform.googleapis.com", "publishers/google/models/gemini-fixture"],
    [
      "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo/locations/us-central1/publishers/google",
      "projects/demo/locations/us-central1/publishers/google/models/gemini-fixture",
    ],
  ])("真实 Vertex adapter 的地址、Key、流输出与预览一致：%s", async (api_url, resource) => {
    const original_fetch = globalThis.fetch;
    const process_fetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "translated" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    globalThis.fetch = process_fetch;
    try {
      const configured = create_model({
        provider: "google-vertex",
        protocol: "google-vertex",
        api_url,
        model_id: "gemini-fixture",
        api_key: "vertex-key",
      });
      const snapshot = read_model_request_snapshot(configured, TEST_REQUEST_IDENTITY);
      const request = create_pi_request(
        snapshot,
        [{ role: "user", content: "ping" }],
        new AbortController().signal,
      );
      const result = await request.stream(request.model, request.context, request.options).result();
      expect(result).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "translated" }],
        usage: { input: 2, output: 1 },
      });
      expect(request.model).toMatchObject({
        api: "google-vertex",
        provider: "google-vertex",
        id: "gemini-fixture",
      });
      expect(process_fetch).toHaveBeenCalledOnce();
      const http = new Request(...process_fetch.mock.calls[0]!);
      expect(http.url).toBe(build_model_request_url(api_url, "google-vertex", "gemini-fixture"));
      expect(http.url).toContain(`/${resource}:streamGenerateContent`);
      expect(http.headers.get("x-goog-api-key")).toBe("vertex-key");
      expect(http.headers.get("user-agent")).toBe(TEST_USER_AGENT);
    } finally {
      globalThis.fetch = original_fetch;
    }
  });

  it("真实 Vertex adapter 的在途请求响应应用取消信号", async () => {
    const original_fetch = globalThis.fetch;
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    globalThis.fetch = async (input, init) => {
      const http = new Request(input, init);
      started();
      return await new Promise<Response>((_resolve, reject) => {
        http.signal.addEventListener("abort", () => reject(http.signal.reason), { once: true });
      });
    };
    try {
      const snapshot = read_model_request_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com",
          model_id: "gemini-fixture",
          api_key: "vertex-key",
        }),
        TEST_REQUEST_IDENTITY,
      );
      const request = create_pi_request(
        snapshot,
        [{ role: "user", content: "ping" }],
        controller.signal,
      );
      const completion = request.stream(request.model, request.context, request.options).result();
      await ready;
      controller.abort();
      expect(await completion).toMatchObject({ stopReason: "aborted" });
    } finally {
      globalThis.fetch = original_fetch;
    }
  });
  it("DeepSeek 别名中转的 Agent 请求保留输出字段与 assistant 历史要求", async () => {
    const model_id = "vendor/deepseek-v4.1-flash:fast";
    const configured = create_model({
      model_id,
      api_url: "https://relay.example/v1",
      thinking: { level: "HIGH" },
    });
    const capability = resolve_model_capability(
      ConfiguredModel.from_json(configured, "test-model"),
      catalog,
    );
    const resolved = resolve_pi_model(
      read_model_request_snapshot(configured, TEST_REQUEST_IDENTITY),
      capability,
      {
        name: "DeepSeek",
        input: ["text"],
        contextWindow: capability.agent_limits.context_window,
        maxTokens: capability.agent_limits.max_output_tokens,
      },
    );
    let payload: unknown;
    await resolved
      .streamSimple(
        resolved.model,
        normalizeContext({
          messages: [
            { role: "user", content: "上一轮", timestamp: 0 },
            {
              ...fauxAssistantMessage("上一轮回复"),
              model: resolved.model.id,
              provider: resolved.model.provider,
              api: resolved.model.api,
            },
            { role: "user", content: "继续", timestamp: 1 },
          ],
        }),
        {
          apiKey: "fake",
          ...(resolved.thinkingLevel === "off" ? {} : { reasoning: resolved.thinkingLevel }),
          onPayload: (value) => {
            payload = value;
            throw new Error("capture-payload");
          },
        },
      )
      .result();
    expect(payload).toMatchObject({
      model: model_id,
      max_tokens: capability.agent_limits.max_output_tokens,
      thinking: { type: "enabled" },
      reasoning_effort: "high",
      messages: [
        { role: "user", content: "上一轮" },
        { role: "assistant", content: "上一轮回复", reasoning_content: "" },
        { role: "user", content: "继续" },
      ],
    });
    expect(payload).not.toHaveProperty("max_completion_tokens");
    expect(payload).not.toHaveProperty("store");
  });
  it.each([
    ["openai-completions", "deepseek-flash", "https://api.deepseek.com"],
    ["openai-responses", "deepseek-flash", "https://api.deepseek.com"],
    ["openai-completions", "deepseek-v4.1-flash", "https://relay.example/v1"],
    ["openai-responses", "deepseek-v4.1-flash", "https://relay.example/v1"],
  ] as const)("%s %s 保留请求 ID 并发送各可用思考等级", async (protocol, model_id, api_url) => {
    for (const [level, effort] of [
      ["OFF", "none"],
      ["LOW", "low"],
      ["HIGH", "high"],
      ["MAX", "max"],
    ] as const) {
      const request = resolve_request({
        protocol,
        api_url,
        model_id,
        thinking: { level },
      });
      const payload = await capture_payload(request);

      expect(payload).toHaveProperty("model", model_id);
      if (protocol === "openai-responses") {
        expect(payload).toHaveProperty("reasoning.effort", effort);
      } else {
        expect(payload).toHaveProperty("thinking.type", level === "OFF" ? "disabled" : "enabled");
        expect(payload["reasoning_effort"]).toBe(level === "OFF" ? undefined : effort);
      }
    }
  });

  it.each(["openai-completions", "openai-responses"] as const)(
    "%s GLM-5.3 由 Pi 目录与适配器生成各可用等级的请求",
    async (protocol) => {
      for (const [level, effort] of [
        ["LOW", "low"],
        ["HIGH", "high"],
        ["MAX", "max"],
      ] as const) {
        const request = resolve_request({
          protocol,
          model_id: "z-ai/glm-5.3",
          thinking: { level },
        });

        expect(await capture_payload(request)).toHaveProperty("reasoning.effort", effort);
      }
    },
  );

  it.each([
    ["openai-completions", "https://ark.cn-beijing.volces.com/api/v3"],
    ["openai-responses", "https://ark.cn-beijing.volces.com/api/v3"],
    ["openai-responses", "https://relay.example/v1"],
  ] as const)("%s 豆包经 %s 保留思考等级并清理自动摘要参数", async (protocol, api_url) => {
    for (const [level, effort] of [
      ["OFF", "minimal"],
      ["LOW", "low"],
      ["MEDIUM", "medium"],
      ["HIGH", "high"],
    ] as const) {
      const request = resolve_request({
        protocol,
        api_url,
        provider: "volcengine",
        model_id: "vendor/doubao-seed-2-1-lite-260915:fast",
        thinking: { level },
      });
      const payload = await capture_payload(request);

      expect(payload).toHaveProperty(
        protocol === "openai-completions" ? "reasoning_effort" : "reasoning.effort",
        effort,
      );
      expect(payload).not.toHaveProperty("reasoning.summary");
      if (protocol === "openai-responses" && level !== "OFF")
        expect(payload).toHaveProperty("include", ["reasoning.encrypted_content"]);
    }
  });

  it.each([
    ["openai-completions", "openai-compatible", "openai-completions"],
    ["openai-responses", "openai", "openai-responses"],
    ["sakura", "openai-compatible", "openai-completions"],
    ["anthropic-messages", "anthropic", "anthropic-messages"],
    ["google-generative-ai", "google", "google-generative-ai"],
  ] as const)("把 %s 映射到 %s/%s", (protocol, provider, api) => {
    const snapshot = read_model_request_snapshot(create_model({ protocol }), TEST_REQUEST_IDENTITY);
    const capability = resolve_model_capability(
      ConfiguredModel.from_json(create_model({ protocol }), "test-model"),
      catalog,
    );
    const resolved = resolve_pi_model(snapshot, capability, {
      name: "Test",
      contextWindow: 32_000,
      maxTokens: 4096,
      input: ["text"],
    });

    expect(resolved.model).toMatchObject({ provider, api, name: "Test" });
  });

  it.each([
    ["opencode", "openai-completions", "gpt-5-mini"],
    ["opencode-go", "openai-responses", "gpt-5-mini"],
    ["opencode-go", "anthropic-messages", "claude-sonnet-4-5"],
    ["opencode", "google-generative-ai", "gemini-2.5-flash"],
  ] as const)(
    "%s adapter 在实际 HTTP 请求中发送应用会话身份",
    async (provider, protocol, model_id) => {
      const original_fetch = globalThis.fetch;
      const process_fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(JSON.stringify({ error: { code: 400, message: "fake upstream" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      );
      globalThis.fetch = process_fetch;
      try {
        const snapshot = read_model_request_snapshot(
          create_model({
            protocol,
            provider,
            api_url: "https://proxy.example/v1",
            model_id,
          }),
          TEST_REQUEST_IDENTITY,
        );
        const request = create_pi_request(
          snapshot,
          [{ role: "user", content: "ping" }],
          new AbortController().signal,
        );

        expect(request.model.provider).toBe(provider);
        await request.stream(request.model, request.context, request.options).result();

        expect(process_fetch).toHaveBeenCalledOnce();
        const call = process_fetch.mock.calls[0]!;
        const headers = new Request(...call).headers;
        expect(headers.get("x-opencode-session")).toBe("test-session");
        expect(headers.get("user-agent")).toBe(TEST_USER_AGENT);
      } finally {
        globalThis.fetch = original_fetch;
      }
    },
  );

  it("在协议转换前拒绝空业务提示词", () => {
    const snapshot = read_model_request_snapshot(
      create_model({ protocol: "openai-responses" }),
      TEST_REQUEST_IDENTITY,
    );

    expect(() =>
      create_pi_request(snapshot, [{ role: "user", content: "   " }], new AbortController().signal),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  });

  it("让 Pi 构造 OpenAI payload，再应用当前生成、思考和 extra_body 规则", async () => {
    const request = resolve_request({
      protocol: "openai-completions",
      api_url: "https://openai.example/v1/chat/completions",
      model_id: "gpt-5-mini",
      generation: {
        temperature_custom_enable: true,
        temperature: 0.2,
        top_p_custom_enable: true,
        top_p: 0.9,
      },
      request: {
        extra_headers_custom_enable: true,
        extra_headers: { "X-Test": "yes" },
        extra_body_custom_enable: true,
        extra_body: { custom_flag: true },
      },
      thinking: { level: "HIGH" },
    });
    const payload = await capture_payload(request);

    expect(request.model).toMatchObject({
      provider: "openai-compatible",
      api: "openai-completions",
      baseUrl: "https://openai.example/v1",
      reasoning: true,
      input: ["text"],
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        maxTokensField: "max_tokens",
      },
    });
    expect(request.options).toMatchObject({
      apiKey: "key",
      cacheRetention: "none",
      maxRetries: 0,
      temperature: 0.2,
      maxTokens: 4096,
      headers: { "User-Agent": TEST_USER_AGENT, "x-test": "yes" },
    });
    expect(request.options).not.toHaveProperty("timeoutMs");
    expect(payload).toMatchObject({
      model: "gpt-5-mini",
      messages: [
        { role: "system", content: "系统约束" },
        { role: "user", content: "こんにちは" },
      ],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      max_tokens: 4096,
      top_p: 0.9,
      reasoning_effort: "high",
      custom_flag: true,
    });
  });

  it("Sakura 复用 OpenAI wire payload 且不注入模型族 thinking", async () => {
    const request = resolve_request({
      protocol: "sakura",
      model_id: "gpt-5-mini",
      generation: { top_p_custom_enable: true, top_p: 0.8 },
      thinking: { level: "HIGH" },
      request: {
        extra_headers_custom_enable: false,
        extra_body_custom_enable: true,
        extra_body: { custom_flag: true },
      },
    });
    const payload = await capture_payload(request);

    expect(request.model.provider).toBe("openai-compatible");
    expect(payload).toMatchObject({ top_p: 0.8, custom_flag: true });
    expect(payload).not.toHaveProperty("reasoning_effort");
    expect(payload).not.toHaveProperty("thinking");
  });

  it("非推理 Responses 由 Pi 生成 Items，且不注入 reasoning", async () => {
    const request = resolve_request({
      protocol: "openai-responses",
      api_url: "https://openai.example/v1/responses/",
      model_id: "custom-model",
      generation: {
        temperature_custom_enable: true,
        temperature: 0.2,
        top_p_custom_enable: true,
        top_p: 0.9,
      },
      thinking: { level: "OFF" },
    });
    const payload = await capture_payload(request);

    expect(request.model).toMatchObject({
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://openai.example/v1",
      reasoning: false,
    });
    expect(request.model.compat).toEqual({ supportsStrictMode: true });
    expect(request.options).toMatchObject({ temperature: 0.2, maxTokens: 4096 });
    expect(request.options).not.toHaveProperty("reasoningEffort");
    expect(payload).toMatchObject({
      model: "custom-model",
      input: expect.any(Array),
      stream: true,
      store: false,
      temperature: 0.2,
      max_output_tokens: 4096,
      top_p: 0.9,
    });
    expect(payload["input"]).toEqual([
      { role: "developer", content: "系统约束" },
      {
        role: "user",
        content: [{ type: "input_text", text: "こんにちは" }],
      },
    ]);
    expect(payload).not.toHaveProperty("messages");
    expect(payload).not.toHaveProperty("max_tokens");
    expect(payload).not.toHaveProperty("reasoning");
  });

  it("未知 Chat Completions 接入点的工具声明省略 strict 字段", async () => {
    const request = resolve_request({
      protocol: "openai-completions",
      api_url: "https://relay.example/v1",
      model_id: "custom-model",
    });
    const parameters = Type.Object({ value: Type.String() });
    request.context.tools = [{ name: "probe", description: "探针工具", parameters }];

    expect((await capture_payload(request))["tools"]).toEqual([
      { type: "function", function: { name: "probe", description: "探针工具", parameters } },
    ]);
  });

  it("Responses 默认显式发送 strict=false 并原样保留可选参数，显式关闭时省略 strict", async () => {
    const parameters = Type.Object(
      {
        value: Type.String(),
        optional_ids: Type.Optional(Type.Array(Type.Number({ minimum: 1 }), { minItems: 1 })),
      },
      { additionalProperties: false },
    );
    const request = resolve_request({
      protocol: "openai-responses",
      api_url: "https://relay.example/v1",
      model_id: "custom-model",
    });
    request.context.tools = [{ name: "probe", description: "探针工具", parameters }];
    expect((await capture_payload(request))["tools"]).toEqual([
      {
        type: "function",
        name: "probe",
        description: "探针工具",
        parameters,
        strict: false,
      },
    ]);

    const configured = create_model({
      protocol: "openai-responses",
      api_url: "https://relay.example/v1",
      model_id: "custom-model",
    });
    const disabled = resolve_one_shot_pi_request(
      read_model_request_snapshot(configured, TEST_REQUEST_IDENTITY),
      [{ role: "user", content: "ping" }],
      new AbortController().signal,
      {
        ...resolve_model_capability(
          ConfiguredModel.from_json(configured, "fixture"),
          create_pi_model_index([]),
        ),
        compat: { supportsStrictMode: false },
      },
    );
    disabled.context.tools = [{ name: "probe", description: "探针工具", parameters }];
    expect((await capture_payload(disabled))["tools"]).toEqual([
      {
        type: "function",
        name: "probe",
        description: "探针工具",
        parameters,
      },
    ]);
  });

  it("GPT Responses 的 OFF 档显式发送 reasoning.effort=none", async () => {
    const request = resolve_request({
      protocol: "openai-responses",
      model_id: "gpt-5.5",
      thinking: { level: "OFF" },
    });
    const payload = await capture_payload(request);

    expect(request.model.reasoning).toBe(true);
    expect(request.options).not.toHaveProperty("reasoningEffort");
    expect(payload).toHaveProperty("reasoning.effort", "none");
    expect(payload).not.toHaveProperty("reasoning.summary");
    expect(payload).not.toHaveProperty("include");
  });

  it.each([
    { configured: "DEFAULT", override: {}, expected: "DEFAULT" },
    { configured: "OFF", override: {}, expected: "OFF" },
    {
      configured: "HIGH",
      override: { reasoning: { effort: "low" }, model: "effective-id" },
      expected: "LOW",
    },
    { configured: "HIGH", override: { reasoning: { max_tokens: 1000 } }, expected: "CUSTOM" },
  ] as const)(
    "接入点报告 Responses 最终载荷的思考等级 $expected",
    async ({ configured, override, expected }) => {
      const report = vi.fn();
      const request = resolve_request(
        {
          protocol: "openai-responses",
          model_id: "gpt-5.5",
          thinking: { level: configured },
          request: { extra_body_custom_enable: true, extra_body: override },
        },
        report,
      );
      const payload = await capture_payload(request);
      expect(report).toHaveBeenCalledExactlyOnceWith({
        model_id: payload["model"],
        thinking_level: expected,
      });
    },
  );

  it("接入点可以从 Anthropic 自动生成的预算识别实际选用的档位", async () => {
    const report = vi.fn();
    const request = resolve_request(
      {
        protocol: "anthropic-messages",
        model_id: "claude-sonnet-4-5",
        thinking: { level: "LOW" },
      },
      report,
    );
    const payload = await capture_payload(request);
    expect(payload["thinking"]).toMatchObject({
      type: "enabled",
      budget_tokens: expect.any(Number),
    });
    expect(report).toHaveBeenCalledExactlyOnceWith({
      model_id: "claude-sonnet-4-5",
      thinking_level: "LOW",
    });
  });

  it("GPT Responses 的可用等级启用 Pi reasoning 连续性", async () => {
    const request = resolve_request({
      protocol: "openai-responses",
      model_id: "gpt-5.5",
      thinking: { level: "XHIGH" },
    });
    const payload = await capture_payload(request);

    expect(request.model.reasoning).toBe(true);
    expect(request.options).toMatchObject({ reasoningEffort: "xhigh" });
    expect(payload).toMatchObject({
      reasoning: { effort: "xhigh", summary: "auto" },
      include: ["reasoning.encrypted_content"],
    });
    expect(payload["input"]).toEqual([
      { role: "developer", content: "系统约束" },
      {
        role: "user",
        content: [{ type: "input_text", text: "こんにちは" }],
      },
    ]);
  });

  it("Kimi K3 的可用等级由 Pi 直接生成最终 payload", async () => {
    const request = resolve_request({
      protocol: "openai-completions",
      model_id: "kimi-k3",
      thinking: { level: "HIGH" },
    });
    const payload = await capture_payload(request);

    expect(request.model).toMatchObject({ reasoning: true });
    expect(payload).toHaveProperty("reasoning_effort", "high");
  });

  it.each(["grok-4.6", "grok-4.7"] as const)("%s 在原生端点发送极高思考字段", async (model_id) => {
    const grok_request = resolve_request({
      protocol: "openai-completions",
      api_url: "https://api.x.ai/v1",
      model_id: `vendor/${model_id}-fast`,
      thinking: { level: "XHIGH" },
    });
    await expect(capture_payload(grok_request)).resolves.toHaveProperty(
      "reasoning_effort",
      "xhigh",
    );
  });

  it.each(["openai-completions", "openai-responses"] as const)(
    "%s DeepSeek V4 Pro 由 Pi 目录与适配器生成各可用等级的请求",
    async (protocol) => {
      for (const [level, effort] of [
        ["OFF", undefined],
        ["HIGH", "high"],
        ["MAX", "max"],
      ] as const) {
        const request = resolve_request({
          protocol,
          api_url: "https://api.deepseek.com/v1",
          model_id: "deepseek-v4-pro",
          thinking: { level },
        });
        const payload = await capture_payload(request);
        if (protocol === "openai-responses") {
          expect(payload).toHaveProperty("reasoning.effort", effort ?? "none");
        } else {
          expect(payload).toHaveProperty("thinking.type", level === "OFF" ? "disabled" : "enabled");
          expect(payload["reasoning_effort"]).toBe(effort);
        }
      }
    },
  );

  it("Responses 未收录模型即使选择 HIGH 也不启用 reasoning", async () => {
    const request = resolve_request({
      protocol: "openai-responses",
      model_id: "custom-reasoning-model",
      thinking: { level: "HIGH" },
    });
    const payload = await capture_payload(request);

    expect(request.model.reasoning).toBe(false);
    expect(request.options).not.toHaveProperty("reasoningEffort");
    expect(payload).not.toHaveProperty("reasoning");
    expect(payload).not.toHaveProperty("include");
  });

  it("让 Pi 按 catalog 为 Anthropic legacy 模型构造 budget thinking", async () => {
    const request = resolve_request({
      protocol: "anthropic-messages",
      api_url: "https://anthropic.example/",
      model_id: "claude-sonnet-4-5",
      generation: {
        temperature_custom_enable: true,
        temperature: 0.4,
        top_p_custom_enable: true,
        top_p: 0.7,
      },
      thinking: { level: "HIGH" },
      threshold: { output_token_limit: 0 },
    });
    const payload = await capture_payload(request);

    expect(request.options).toMatchObject({
      cacheRetention: "none",
      interleavedThinking: false,
      maxRetries: 0,
      reasoning: "high",
    });
    expect(request.options).not.toHaveProperty("maxTokens");
    expect(request.options).not.toHaveProperty("temperature");
    expect(request.model.maxTokens).toBe(ANTHROPIC_MODELS["claude-sonnet-4-5"]?.maxTokens);
    expect(payload).toMatchObject({
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: "系统约束" }],
      messages: [{ role: "user", content: "こんにちは" }],
      stream: true,
      max_tokens: request.model.maxTokens,
      thinking: { type: "enabled", display: "summarized" },
    });
    const thinking = payload["thinking"];
    if (!is_json_record(thinking)) throw new Error("Anthropic 测试缺少 thinking");
    expect(Number(thinking["budget_tokens"])).toBeGreaterThan(0);
    expect(Number(thinking["budget_tokens"])).toBeLessThan(request.model.maxTokens);
    expect(payload).not.toHaveProperty("temperature");
    expect(payload).not.toHaveProperty("top_p");
  });

  it.each([
    ["claude-opus-4-8", "MAX", "max"],
    ["claude-haiku-5-5", "XHIGH", "xhigh"],
    ["claude-haiku-5-5", "MAX", "max"],
  ] as const)("Anthropic %s 的 %s 保留配置 ID 并启用 adaptive", async (model_id, level, effort) => {
    const request = resolve_request({
      protocol: "anthropic-messages",
      api_url: "https://anthropic-proxy.example/root",
      model_id: `vendor/${model_id}:fast`,
      thinking: { level },
      threshold: { output_token_limit: 0 },
    });
    const payload = await capture_payload(request);

    expect(request.model).toMatchObject({
      id: `vendor/${model_id}:fast`,
      baseUrl: "https://anthropic-proxy.example/root",
      reasoning: true,
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    });
    expect(request.options).toMatchObject({ reasoning: effort });
    expect(request.options).not.toHaveProperty("maxTokens");
    expect(request.model.maxTokens).toBe(ANTHROPIC_MODELS[model_id]?.maxTokens);
    expect(payload).toMatchObject({
      model: `vendor/${model_id}:fast`,
      max_tokens: request.model.maxTokens,
      thinking: { type: "adaptive", display: "summarized" },
    });
    expect(payload).toHaveProperty("output_config.effort", effort);
    expect(payload["messages"]).toEqual([{ role: "user", content: "こんにちは" }]);
  });

  it("未知 Anthropic 模型获得必需的正数输出上限", async () => {
    const request = resolve_request({
      protocol: "anthropic-messages",
      model_id: "provider-defined-claude",
      threshold: { output_token_limit: 0 },
    });
    const payload = await capture_payload(request);

    expect(request.options).not.toHaveProperty("maxTokens");
    expect(request.model.maxTokens).toBeGreaterThan(0);
    expect(payload).toHaveProperty("max_tokens", request.model.maxTokens);
  });

  it("让 Pi 构造 Google contents，并在 extra_body 后强制内部取消信号", async () => {
    const request = resolve_request({
      protocol: "google-generative-ai",
      api_url: "https://google.example",
      model_id: "gemini-2.5-flash",
      generation: {
        temperature_custom_enable: true,
        temperature: 0.2,
        top_p_custom_enable: true,
        top_p: 0.9,
      },
      thinking: { level: "LOW" },
      request: {
        extra_headers_custom_enable: false,
        extra_body_custom_enable: true,
        extra_body: { responseMimeType: "application/json", abortSignal: "bad" },
      },
    });
    const payload = await capture_payload(request);
    const config = payload["config"];
    if (!is_json_record(config)) throw new Error("Google 测试缺少 config");

    expect(request.model.baseUrl).toBe("https://google.example/v1beta");
    expect(payload["contents"]).toEqual([
      { role: "user", parts: [{ text: "系统约束" }] },
      { role: "user", parts: [{ text: "こんにちは" }] },
    ]);
    expect(config).toMatchObject({
      temperature: 0.2,
      maxOutputTokens: 4096,
      topP: 0.9,
      responseMimeType: "application/json",
      abortSignal: request.options.signal,
      thinkingConfig: { includeThoughts: true, thinkingBudget: expect.any(Number) },
    });
  });

  it("Google 自动输出上限不进入最终 payload", async () => {
    const request = resolve_request({
      protocol: "google-generative-ai",
      model_id: "models/gemini-3.7-flash",
      threshold: { output_token_limit: 0 },
      thinking: { level: "LOW" },
    });
    const payload = await capture_payload(request);
    const config = payload["config"];
    if (!is_json_record(config)) throw new Error("Google 测试缺少 config");

    expect(config).not.toHaveProperty("maxOutputTokens");
  });

  it("让 Pi catalog 为带前后缀的 Gemini 保留原始 ID与可用等级", async () => {
    const request = resolve_request({
      protocol: "google-generative-ai",
      api_url: "https://google-proxy.example/api",
      model_id: "vendor/models/gemini-3.6-flash:free",
      thinking: { level: "HIGH" },
    });
    const payload = await capture_payload(request);
    const config = payload["config"];
    if (!is_json_record(config)) throw new Error("Google 测试缺少 config");

    expect(request.model).toMatchObject({
      id: "vendor/models/gemini-3.6-flash:free",
      baseUrl: "https://google-proxy.example/api/v1beta",
      reasoning: true,
    });
    expect(request.options).toMatchObject({ reasoning: "high" });
    expect(payload["model"]).toBe("vendor/models/gemini-3.6-flash:free");
    expect(config["thinkingConfig"]).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
  });
});

describe("真实适配器的产品参数", () => {
  it("Responses 适配器将模型速度配置送入实际请求", async () => {
    const configured = ConfiguredModel.from_json(
      create_model({ protocol: "openai-responses", request: { speed_level: "FAST" } }),
      "test",
    );
    const request = resolve_one_shot_pi_request(
      read_model_request_snapshot(configured.to_json(), TEST_REQUEST_IDENTITY),
      [{ role: "user", content: "Hello" }],
      new AbortController().signal,
      resolve_model_capability(configured, create_pi_model_index([])),
    );
    const payload = await capture_payload(request);
    expect(payload.service_tier).toBe("priority");
  });

  it.each([
    ["openai-completions", "sample", { thinkingFormat: "openrouter" }],
    ["openai-completions", "sample", { thinkingFormat: "deepseek" }],
    ["openai-completions", "sample", { thinkingFormat: "qwen-chat-template" }],
    ["openai-responses", "sample", {}],
    ["anthropic-messages", "claude-sonnet-4-5", {}],
    ["anthropic-messages", "claude-opus-4-8", { forceAdaptiveThinking: true }],
    ["google-generative-ai", "gemini-2.5-flash", {}],
  ] as const)("%s %s %j 保持默认时省略思考控制", async (protocol, model_id, compat) => {
    const configured = ConfiguredModel.from_json(
      create_model({ protocol, model_id, thinking: { level: "DEFAULT" } }),
      "test",
    );
    const capability = {
      ...resolve_model_capability(configured, create_pi_model_index([])),
      reasoning: true,
      available_thinking_levels: ["DEFAULT", "OFF", "HIGH"] as const,
      compat,
    };
    const snapshot = read_model_request_snapshot(configured.to_json(), TEST_REQUEST_IDENTITY);
    const request = resolve_one_shot_pi_request(
      snapshot,
      [{ role: "user", content: "Hello" }],
      new AbortController().signal,
      capability,
    );
    const payload = await capture_payload(request);
    for (const field of [
      "reasoning",
      "reasoning_effort",
      "thinking",
      "enable_thinking",
      "chat_template_kwargs",
      "output_config.effort",
      "config.thinkingConfig",
    ])
      expect(payload).not.toHaveProperty(field);
    expect(request.model.reasoning).toBe(true);
  });

  it("官方接入点优先使用自身模板，未知中转沿用原目录回退", async () => {
    const records = [
      {
        id: "shared",
        provider: "openrouter",
        api: "openai-completions" as const,
        baseUrl: "https://router.example/v1",
        reasoning: true,
        contextWindow: 32000,
        maxTokens: 4096,
        compat: { thinkingFormat: "openrouter" as const },
      },
      {
        id: "shared",
        provider: "nvidia",
        api: "openai-completions" as const,
        baseUrl: "https://integrate.api.nvidia.com/v1",
        reasoning: true,
        contextWindow: 32000,
        maxTokens: 4096,
        compat: { supportsReasoningEffort: false },
      },
    ];
    for (const api_url of ["https://integrate.api.nvidia.com/v1", "https://relay.example/v1"]) {
      const configured = ConfiguredModel.from_json(
        create_model({ model_id: "shared", api_url, thinking: { level: "LOW" } }),
        "test",
      );
      const request = resolve_one_shot_pi_request(
        read_model_request_snapshot(configured.to_json(), TEST_REQUEST_IDENTITY),
        [{ role: "user", content: "Hello" }],
        new AbortController().signal,
        resolve_model_capability(configured, create_pi_model_index(records)),
      );
      const payload = await capture_payload(request);
      if (api_url.includes("nvidia.com")) expect(payload).not.toHaveProperty("reasoning");
      else expect(payload).toHaveProperty("reasoning.effort", "low");
    }
  });
});

type ResolvedRequest = ReturnType<typeof resolve_one_shot_pi_request>;

describe.each(["openai-responses", "anthropic-messages"] as const)(
  "%s 会话内 effort",
  (protocol) => {
    it.each([
      ["显式等级", "HIGH", {}, true],
      ["默认等级", "DEFAULT", {}, false],
      [
        "自定义 reasoning",
        "HIGH",
        { reasoning: { effort: "low" } },
        protocol === "anthropic-messages",
      ],
    ] as const)("%s 决定历史标记与顶层思考字段", async (_name, level, extra_body, markers) => {
      const api = protocol === "anthropic-messages" ? "anthropic-messages" : "openai-responses";
      const record: PiCatalogModel = {
        id: "fixture-model",
        api,
        provider: protocol === "anthropic-messages" ? "anthropic" : "openai",
        baseUrl: "https://native.example/v1",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_000,
        ...(protocol === "anthropic-messages" ? { thinkingLevelMap: { off: null } } : {}),
        compat: {
          supportsMidConvoEffort: true,
          ...(protocol === "anthropic-messages" ? { forceAdaptiveThinking: true } : {}),
        },
      };
      const configured = create_model({
        protocol,
        model_id: record.id,
        api_url: record.baseUrl,
        thinking: { level },
        request: { extra_body_custom_enable: true, extra_body },
      });
      const request = resolve_one_shot_pi_request(
        read_model_request_snapshot(configured, TEST_REQUEST_IDENTITY),
        [{ role: "user", content: "继续" }],
        new AbortController().signal,
        resolve_model_capability(
          ConfiguredModel.from_json(configured, "test"),
          create_pi_model_index([record]),
        ),
      );
      const payload = await capture_payload(
        request,
        normalizeContext({
          messages: [
            { role: "user", content: "上一轮", timestamp: 0 },
            {
              ...fauxAssistantMessage("上一轮回答"),
              api,
              provider: request.model.provider,
              model: record.id,
              thinkingLevel: "low",
              providerThinkingLevel: "low",
            },
            { role: "user", content: "继续", timestamp: 1 },
          ],
        }),
      );
      const messages = payload[protocol === "anthropic-messages" ? "messages" : "input"];
      if (!Array.isArray(messages)) throw new Error("未捕获最终历史");
      const efforts = messages.filter(is_json_record).flatMap((message) => {
        const config =
          protocol === "anthropic-messages"
            ? message["output_config"]
            : message["type"] === "configuration_update"
              ? message["reasoning"]
              : undefined;
        return is_json_record(config) ? [config["effort"]] : [];
      });
      expect(efforts).toEqual(markers ? ["low", "high"] : []);
      if (level === "DEFAULT") {
        expect(payload).not.toHaveProperty("reasoning");
        expect(payload).not.toHaveProperty("thinking");
        expect(payload).not.toHaveProperty("output_config.effort");
      } else if (!markers) expect(payload).toHaveProperty("reasoning.effort", "low");
    });
  },
);

describe("统一多模态请求", () => {
  it.each([
    [
      "doubao-seed-2-1-lite-260915",
      { type: "input_audio", audio_url: "data:audio/mpeg;base64,YWJj" },
    ],
    [
      "doubao-seed-2-1-pro-260915",
      { type: "input_audio", audio_url: "data:audio/mpeg;base64,YWJj" },
    ],
    [
      "qwen3.8-omni-flash",
      { type: "input_audio", data: "data:audio/mpeg;base64,YWJj", format: "mp3" },
    ],
  ])("%s 将供应商音频策略应用到 Pi 最终载荷", async (model_id, audio) => {
    const request = create_pi_request(
      read_model_request_snapshot(
        create_model({
          model_id,
          provider: model_id.startsWith("qwen")
            ? "aliyun"
            : model_id.startsWith("doubao")
              ? "volcengine"
              : "custom",
          protocol: "openai-responses",
        }),
        TEST_REQUEST_IDENTITY,
      ),
      [{ role: "user", content: [{ type: "audio", mime_type: "audio/mpeg", data: "YWJj" }] }],
      new AbortController().signal,
    );
    expect((await capture_payload(request))["input"]).toEqual([{ role: "user", content: [audio] }]);
  });

  it("Vertex 沿用 Google 媒体结构", async () => {
    const request = create_pi_request(
      read_model_request_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com/v1/projects/test/locations/global",
          model_id: "gemini-2.5-flash",
        }),
        TEST_REQUEST_IDENTITY,
      ),
      [{ role: "user", content: [{ type: "video", mime_type: "video/mp4", data: "YWJj" }] }],
      new AbortController().signal,
    );
    expect(request.model.api).toBe("google-vertex");
    expect((await capture_payload(request))["contents"]).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: "YWJj" } }] },
    ]);
  });

  it("OAuth Responses 保留视频并沿用账户载荷约束", async () => {
    const request = create_pi_request(
      read_model_request_snapshot(
        create_model({
          protocol: "openai-responses",
          provider: "chatgpt",
          api_url: "https://api.openai.com/v1",
        }),
        TEST_REQUEST_IDENTITY,
      ),
      [{ role: "user", content: [{ type: "video", mime_type: "video/mp4", data: "YWJj" }] }],
      new AbortController().signal,
    );
    const payload = await capture_payload(request);
    expect(payload).toMatchObject({
      store: false,
      stream: true,
      input: [
        {
          role: "user",
          content: [{ type: "input_video", video_url: "data:video/mp4;base64,YWJj" }],
        },
      ],
    });
  });

  it.each([
    "openai-completions",
    "openai-responses",
    "google-generative-ai",
    "anthropic-messages",
    "sakura",
  ] as const)("%s 没有文字的音频消息仍会发送", async (protocol) => {
    const request = create_pi_request(
      read_model_request_snapshot(create_model({ protocol }), TEST_REQUEST_IDENTITY),
      [{ role: "user", content: [{ type: "audio", mime_type: "audio/wav", data: "YWJj" }] }],
      new AbortController().signal,
    );
    expect(JSON.stringify(await capture_payload(request))).toContain("YWJj");
  });
});

/** 使用统一模型夹具生成可直接交给 Pi adapter 的 OneShot 请求。 */
function resolve_request(
  overrides: JsonRecord,
  on_effective_model?: Parameters<typeof resolve_one_shot_pi_request>[4],
): ResolvedRequest {
  const snapshot = read_model_request_snapshot(create_model(overrides), TEST_REQUEST_IDENTITY);
  return create_pi_request(
    snapshot,
    [
      { role: "system", content: " 系统约束 " },
      { role: "user", content: " こんにちは " },
    ],
    new AbortController().signal,
    on_effective_model,
  );
}

/** 在真实 adapter 的 onPayload 边界截获最终 payload，避免发起网络请求。 */
async function capture_payload(
  request: ResolvedRequest,
  context = request.context,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  const production_on_payload = request.options.onPayload;
  const options: ProviderStreamOptions = {
    ...request.options,
    onPayload: async (payload: unknown, model: Model<string>) => {
      captured = (await production_on_payload?.(payload, model)) ?? payload;
      throw new Error("capture-payload");
    },
  };
  await request.stream(request.model, context, options).result();
  if (!is_json_record(captured)) throw new Error("未捕获 Pi payload");
  return captured;
}

/** 构造 policy 所需的最小模型配置，单项测试只覆盖关心字段。 */
function create_model(overrides: JsonRecord = {}): JsonRecord {
  return {
    protocol: "openai-completions",
    api_key: "key",
    api_url: "https://example.com/v1",
    generation: {},
    model_id: "gpt-5-mini",
    request: {
      extra_body_custom_enable: false,
      extra_headers_custom_enable: false,
    },
    thinking: { level: "OFF" },
    threshold: { output_token_limit: 4096 },
    ...overrides,
  };
}
