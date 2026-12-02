import { providers } from "../../test/model-provider-fixture";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  normalizeContext,
  type Model,
  type ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { is_json_record, type JsonRecord } from "../../domain/json";
import { normalize_model_config } from "../../domain/model";
import { read_model_request_snapshot } from "./llm-request";
import { resolve_one_shot_pi_request, resolve_pi_model } from "./llm-pi";
import { resolve_model_capability } from "./model-capability";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";
import { DEFAULT_MODEL_AGENT_CONFIG } from "../../domain/model-agent";
import { build_model_request_url } from "../../domain/model-endpoint";

const catalog = create_pi_model_index(
  ["openai", "mistral"].map((provider) => ({
    id: "fixture-model",
    provider,
    api: provider === "openai" ? "openai-responses" : "mistral-conversations",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 8_000,
    thinkingLevelMap: { off: "none", high: "high", low: "low", max: "max" },
  })),
);
/** 通过自有目录验证产品配置传到真实适配器的请求契约。 */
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
      providers,
    ),
    on_effective_model,
  );

const TEST_USER_AGENT = "LinguaGacha/Test";
/** 用同一请求身份和供应商目录生成适配器输入。 */
function read_snapshot(model: JsonRecord) {
  return read_model_request_snapshot(
    model,
    { user_agent: TEST_USER_AGENT, session_id: "test-session" },
    providers.resolve(model["provider"]),
  );
}

describe("pi-ai 请求适配", () => {
  it.each([
    ["DEFAULT", undefined],
    ["OFF", "none"],
    ["MAX", "max"],
  ] as const)("官方 Mistral 按 %s 档位发送原生请求字段", async (level, effort) => {
    const request = resolve_request({
      provider: "mistral",
      protocol: "mistral-conversations",
      api_url: "https://api.mistral.ai/v1",
      model_id: "fixture-model",
      thinking: { level },
      threshold: { output_token_limit: 0 },
      generation: { top_p: 0.8, top_p_custom_enable: true },
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}, { status: 400 }));
    await request.stream(request.model, request.context, { ...request.options, fetch }).result();
    const sent = new Request(...fetch.mock.calls[0]!);
    const payload = await sent.json();
    expect(payload.reasoning_effort).toBe(effort);
    if (level === "DEFAULT") {
      expect(payload).toHaveProperty("top_p", 0.8);
      expect(payload).not.toHaveProperty("max_tokens");
      expect(payload).not.toHaveProperty("stream_options");
    }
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
      const snapshot = read_snapshot(configured);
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
      const snapshot = read_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com",
          model_id: "gemini-fixture",
          api_key: "vertex-key",
        }),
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
  it.each([
    ["openai-completions", "openai-compatible", "openai-completions"],
    ["openai-responses", "openai", "openai-responses"],
    ["anthropic-messages", "anthropic", "anthropic-messages"],
    ["google-generative-ai", "google", "google-generative-ai"],
  ] as const)("把 %s 映射到 %s/%s", (protocol, provider, api) => {
    const snapshot = read_snapshot(create_model({ protocol }));
    const capability = resolve_model_capability(
      normalize_model_config(create_model({ protocol }), "test-model"),
      catalog,
      providers,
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
    ["opencode", "openai-completions", "fixture-model"],
    ["opencode-go", "openai-responses", "fixture-model"],
    ["opencode-go", "anthropic-messages", "fixture-model"],
    ["opencode", "google-generative-ai", "fixture-model"],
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
        const snapshot = read_snapshot(
          create_model({
            protocol,
            provider,
            api_url: "https://proxy.example/v1",
            model_id,
          }),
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
    const snapshot = read_snapshot(create_model({ protocol: "openai-responses" }));

    expect(() =>
      create_pi_request(snapshot, [{ role: "user", content: "   " }], new AbortController().signal),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  });

  it("Sakura 复用 OpenAI wire payload 且不注入模型族 thinking", async () => {
    const request = resolve_request({
      provider: "sakura",
      protocol: "sakura",
      model_id: "fixture-model",
      generation: { top_p_custom_enable: true, top_p: 0.8 },
      thinking: { level: "HIGH" },
      request: {
        extra_headers_custom_enable: false,
        extra_body_custom_enable: true,
        extra_body: { custom_flag: true },
      },
    });
    const payload = await capture_payload(request);

    expect(request.model).toMatchObject({
      provider: "openai-compatible",
      api: "openai-completions",
    });
    expect(payload).toMatchObject({ top_p: 0.8, custom_flag: true });
    expect(payload).not.toHaveProperty("reasoning_effort");
    expect(payload).not.toHaveProperty("thinking");
  });

  it("继承上游的供应商改用代理地址后仍保持上游供应商身份", () => {
    const request = resolve_request({
      provider: "zhipu",
      protocol: "openai-completions",
      api_url: "https://proxy.example/v1",
      model_id: "fixture-model",
    });
    expect(request.model).toMatchObject({
      provider: "zai",
      api: "openai-completions",
      baseUrl: "https://proxy.example/v1",
    });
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
      read_snapshot(configured),
      [{ role: "user", content: "ping" }],
      new AbortController().signal,
      {
        ...resolve_model_capability(
          normalize_model_config(configured, "fixture"),
          create_pi_model_index([]),
          providers,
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
          provider: "openai",
          model_id: "fixture-model",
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
        provider: record.provider,
        model_id: record.id,
        api_url: "https://native.example/v1",
        thinking: { level },
        request: { extra_body_custom_enable: true, extra_body },
      });
      const request = resolve_one_shot_pi_request(
        read_snapshot(configured),
        [{ role: "user", content: "继续" }],
        new AbortController().signal,
        resolve_model_capability(
          normalize_model_config(configured, "test"),
          create_pi_model_index([record]),
          providers,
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
    ["audio_url", { type: "input_audio", audio_url: "data:audio/mpeg;base64,YWJj" }],
    ["data_uri", { type: "input_audio", data: "data:audio/mpeg;base64,YWJj", format: "mp3" }],
  ] as const)("按目录的 %s 策略发送 Responses 音频", async (format, expected) => {
    const configured = normalize_model_config(
      create_model({ protocol: "openai-responses" }),
      "audio",
    );
    const request = resolve_one_shot_pi_request(
      read_snapshot(configured),
      [{ role: "user", content: [{ type: "audio", mime_type: "audio/mpeg", data: "YWJj" }] }],
      new AbortController().signal,
      {
        ...resolve_model_capability(configured, catalog, providers),
        request: { responses_audio_format: format },
      },
    );
    expect((await capture_payload(request))["input"]).toEqual([
      { role: "user", content: [expected] },
    ]);
  });
  it("Vertex 沿用 Google 媒体结构", async () => {
    const request = create_pi_request(
      read_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com/v1/projects/test/locations/global",
          model_id: "fixture-model",
        }),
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
      read_snapshot(
        create_model({
          protocol: "siwc",
          provider: "chatgpt",
          api_url: "https://api.openai.com/v1",
        }),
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
      read_snapshot(create_model({ protocol })),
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
  const snapshot = read_snapshot(create_model(overrides));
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
    model_id: "fixture-model",
    request: {
      extra_body_custom_enable: false,
      extra_headers_custom_enable: false,
    },
    thinking: { level: "OFF" },
    threshold: { output_token_limit: 4096 },
    ...overrides,
  };
}
