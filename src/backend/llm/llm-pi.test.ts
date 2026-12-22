import {
  fauxAssistantMessage,
  normalizeContext,
  type Model,
  type ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { is_json_record, type JsonRecord, type JsonValue } from "../../domain/json";
import { build_model_request_url } from "../../domain/model-endpoint";
import { providers } from "../../test/model-provider-fixture";
import { resolve_one_shot_pi_request } from "./llm-pi";
import { read_model_request_snapshot } from "./llm-request";
import { resolve_connection_capability } from "./model-capability";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";

const TEST_UA = "LinguaGacha/Test";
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

afterEach(() => vi.unstubAllGlobals());

const create_model = (overrides: JsonRecord = {}): JsonRecord => ({
  protocol: "openai-completions",
  api_key: "key",
  api_url: "https://example.com/v1",
  generation: {},
  model_id: "fixture-model",
  request: { extra_body_custom_enable: false, extra_headers_custom_enable: false },
  thinking: { level: "OFF" },
  threshold: { output_token_limit: 4096 },
  ...overrides,
});

const read_snapshot = (model: JsonRecord) =>
  read_model_request_snapshot(
    model,
    { user_agent: TEST_UA, session_id: "test-session" },
    providers.resolve(model["provider"]),
  );

/** 让能力匹配和 Pi 适配器使用同一份请求快照。 */
function create_pi_request(
  snapshot: Parameters<typeof resolve_one_shot_pi_request>[0],
  messages: Parameters<typeof resolve_one_shot_pi_request>[1],
  signal = new AbortController().signal,
  on_effective_model?: Parameters<typeof resolve_one_shot_pi_request>[4],
  agent?: JsonValue,
) {
  return resolve_one_shot_pi_request(
    snapshot,
    messages,
    signal,
    resolve_connection_capability(snapshot, agent, catalog, providers.overrides),
    on_effective_model,
  );
}

const resolve_request = (
  overrides: JsonRecord,
  on_effective_model?: Parameters<typeof resolve_one_shot_pi_request>[4],
) => {
  const model = create_model(overrides);
  return create_pi_request(
    read_snapshot(model),
    [
      { role: "system", content: " 系统约束 " },
      { role: "user", content: " こんにちは " },
    ],
    new AbortController().signal,
    on_effective_model,
    model["agent"],
  );
};

/** 在真实适配器应用完产品策略后截取载荷，发送前中断。 */
async function capture_payload(
  request: ReturnType<typeof resolve_one_shot_pi_request>,
  context = request.context,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  const prod = request.options.onPayload;
  const options: ProviderStreamOptions = {
    ...request.options,
    onPayload: async (payload: unknown, model: Model<string>) => {
      captured = (await prod?.(payload, model)) ?? payload;
      throw new Error("capture-payload");
    },
  };
  await request.stream(request.model, context, options).result();
  if (!is_json_record(captured)) throw new Error("未捕获 Pi payload");
  return captured;
}

describe("pi-ai 请求适配", () => {
  it("Mistral 思考档位、Vertex 地址、凭据、流式请求与取消按协议生效", async () => {
    for (const [level, effort] of [
      ["DEFAULT", undefined],
      ["OFF", "none"],
      ["MAX", "max"],
    ] as const) {
      const req = resolve_request({
        provider: "mistral",
        protocol: "mistral-conversations",
        api_url: "https://api.mistral.ai/v1",
        thinking: { level },
        threshold: { output_token_limit: 0 },
        generation: { top_p: 0.8, top_p_custom_enable: true },
      });
      const f = vi.fn<typeof fetch>(async () => Response.json({}, { status: 400 }));
      await req.stream(req.model, req.context, { ...req.options, fetch: f }).result();
      const payload = await new Request(...f.mock.calls[0]!).json();
      expect(payload.reasoning_effort).toBe(effort);
      if (level === "DEFAULT") expect(payload).toHaveProperty("top_p", 0.8);
    }

    // Vertex 流输出、地址拼接、API Key 与取消
    const vertex_url =
      "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo/locations/us-central1/publishers/google";
    const sse_fetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "translated" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    vi.stubGlobal("fetch", sse_fetch);
    const vreq = create_pi_request(
      read_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: vertex_url,
          model_id: "gemini-fixture",
          api_key: "vk",
        }),
      ),
      [{ role: "user", content: "ping" }],
    );
    expect(await vreq.stream(vreq.model, vreq.context, vreq.options).result()).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "translated" }],
      usage: { input: 2, output: 1 },
    });
    const sent = new Request(...sse_fetch.mock.calls[0]!);
    expect(sent.url).toBe(build_model_request_url(vertex_url, "google-vertex", "gemini-fixture"));
    expect(sent.headers.get("x-goog-api-key")).toBe("vk");

    const ac = new AbortController();
    const ready = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const http = new Request(input, init);
      ready.resolve();
      return await new Promise<Response>((_res, rej) => {
        http.signal.addEventListener("abort", () => rej(http.signal.reason), { once: true });
      });
    });
    const cancel_req = create_pi_request(
      read_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com",
          api_key: "vk",
        }),
      ),
      [{ role: "user", content: "ping" }],
      ac.signal,
    );
    const pending = cancel_req
      .stream(cancel_req.model, cancel_req.context, cancel_req.options)
      .result();
    await ready.promise;
    ac.abort();
    expect(await pending).toMatchObject({ stopReason: "aborted" });
  });

  it("OpenCode 会话头随供应商或直连主机生效，显式请求头优先", async () => {
    for (const [provider, protocol, api_url, override] of [
      ["opencode", "openai-completions", "https://proxy.example/v1"],
      ["opencode-go", "openai-responses", "https://proxy.example/v1"],
      ["opencode-go", "anthropic-messages", "https://proxy.example/v1"],
      ["opencode", "google-generative-ai", "https://proxy.example/v1"],
      ["custom", "openai-completions", "https://opencode.ai/zen/v1"],
      ["opencode", "openai-completions", "https://proxy.example/v1", "custom-session"],
    ] as const) {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { code: 400 } }, { status: 400 }),
      );
      vi.stubGlobal("fetch", fetch);
      const req = resolve_request({
        provider,
        protocol,
        api_url,
        request: {
          extra_headers_custom_enable: !!override,
          extra_headers: override ? { "X-OpenCode-Session": override } : {},
        },
      });
      await req.stream(req.model, req.context, req.options).result();
      expect(new Request(...fetch.mock.calls[0]!).headers.get("x-opencode-session")).toBe(
        override ?? "test-session",
      );
    }
  });

  it("拒绝空提示词，工具 strict、思考等级上报、Anthropic max_tokens 回退与多模态策略生效", async () => {
    expect(() =>
      create_pi_request(read_snapshot(create_model({ protocol: "openai-responses" })), [
        { role: "user", content: "   " },
      ]),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));

    const params = Type.Object(
      {
        value: Type.String(),
        optional_ids: Type.Optional(Type.Array(Type.Number({ minimum: 1 }))),
      },
      { additionalProperties: false },
    );
    const comp = resolve_request({
      protocol: "openai-completions",
      api_url: "https://relay.example/v1",
      model_id: "c",
    });
    comp.context.tools = [{ name: "probe", description: "探针", parameters: params }];
    expect((await capture_payload(comp))["tools"]).toEqual([
      { type: "function", function: { name: "probe", description: "探针", parameters: params } },
    ]);

    const snapshot = read_snapshot(
      create_model({
        protocol: "openai-responses",
        api_url: "https://relay.example/v1",
        model_id: "c",
      }),
    );
    const messages = [{ role: "user" as const, content: "ping" }];
    const resp = create_pi_request(snapshot, messages);
    resp.context.tools = [{ name: "probe", description: "探针", parameters: params }];
    expect((await capture_payload(resp))["tools"]).toEqual([
      { type: "function", name: "probe", description: "探针", parameters: params, strict: false },
    ]);

    const no_strict = resolve_one_shot_pi_request(
      snapshot,
      messages,
      new AbortController().signal,
      {
        ...resolve_connection_capability(snapshot, undefined, catalog, providers.overrides),
        compat: { supportsStrictMode: false },
      },
    );
    no_strict.context.tools = [{ name: "probe", description: "探针", parameters: params }];
    expect((await capture_payload(no_strict))["tools"]).toEqual([
      { type: "function", name: "probe", description: "探针", parameters: params },
    ]);

    for (const [lvl, override, expected] of [
      ["DEFAULT", {}, "DEFAULT"],
      ["OFF", {}, "OFF"],
      ["HIGH", { reasoning: { effort: "low" }, model: "effective-id" }, "LOW"],
      ["HIGH", { reasoning: { max_tokens: 1000 } }, "CUSTOM"],
    ] as const) {
      const report = vi.fn();
      const payload = await capture_payload(
        resolve_request(
          {
            protocol: "openai-responses",
            provider: "openai",
            thinking: { level: lvl },
            request: { extra_body_custom_enable: true, extra_body: override },
          },
          report,
        ),
      );
      expect(report).toHaveBeenCalledExactlyOnceWith({
        model_id: payload["model"],
        thinking_level: expected,
      });
    }

    const fallback = resolve_request({
      protocol: "anthropic-messages",
      model_id: "unknown-claude",
      threshold: { output_token_limit: 0 },
    });
    const batch_cap = resolve_request({
      protocol: "anthropic-messages",
      model_id: "unknown-claude",
      threshold: { output_token_limit: 2048 },
      agent: { context_window: 0, max_output_tokens: 8192 },
    });
    expect(await capture_payload(fallback)).toHaveProperty("max_tokens", fallback.model.maxTokens);
    expect(await capture_payload(batch_cap)).toHaveProperty("max_tokens", 2048);
    // 多模态：Responses 音频默认 audio_url 并支持请求策略覆写，保留 Vertex/OAuth 视频
    const audio_snapshot = read_snapshot(create_model({ protocol: "openai-responses" }));
    const audio_messages = [
      {
        role: "user" as const,
        content: [{ type: "audio" as const, mime_type: "audio/mpeg", data: "YWJj" }],
      },
    ];
    for (const [request, expected] of [
      [undefined, { type: "input_audio", audio_url: "data:audio/mpeg;base64,YWJj" }],
      [
        { responses_audio_format: "data_uri" as const },
        { type: "input_audio", data: "data:audio/mpeg;base64,YWJj", format: "mp3" },
      ],
    ] as const) {
      const req = resolve_one_shot_pi_request(
        audio_snapshot,
        audio_messages,
        new AbortController().signal,
        {
          ...resolve_connection_capability(audio_snapshot, undefined, catalog, providers.overrides),
          ...(request ? { request } : {}),
        },
      );
      expect((await capture_payload(req))["input"]).toEqual([
        { role: "user", content: [expected] },
      ]);
    }
    const vertex = create_pi_request(
      read_snapshot(
        create_model({
          provider: "google-vertex",
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com/v1/projects/t/locations/global",
        }),
      ),
      [{ role: "user", content: [{ type: "video", mime_type: "video/mp4", data: "YWJj" }] }],
    );
    expect((await capture_payload(vertex))["contents"]).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: "YWJj" } }] },
    ]);
    const oauth = create_pi_request(
      read_snapshot(
        create_model({
          protocol: "openai-responses",
          provider: "chatgpt",
          api_url: "https://api.openai.com/v1",
        }),
      ),
      [{ role: "user", content: [{ type: "video", mime_type: "video/mp4", data: "YWJj" }] }],
    );
    expect(await capture_payload(oauth)).toMatchObject({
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

  it.each(["openai-responses", "anthropic-messages"] as const)(
    "%s 会话内 effort 按配置与自定义 reasoning 决定历史标记与顶层思考字段",
    async (protocol) => {
      const record: PiCatalogModel = {
        id: "fixture-model",
        api: protocol,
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
      for (const [level, extra_body, markers] of [
        ["HIGH", {}, true],
        ["DEFAULT", {}, false],
        ["HIGH", { reasoning: { effort: "low" } }, protocol === "anthropic-messages"],
      ] as const) {
        const configured = create_model({
          protocol,
          provider: record.provider,
          api_url: "https://native.example/v1",
          thinking: { level },
          request: { extra_body_custom_enable: true, extra_body },
        });
        const snapshot = read_snapshot(configured);
        const req = resolve_one_shot_pi_request(
          snapshot,
          [{ role: "user", content: "继续" }],
          new AbortController().signal,
          resolve_connection_capability(
            snapshot,
            undefined,
            create_pi_model_index([record]),
            providers.overrides,
          ),
        );
        const payload = await capture_payload(
          req,
          normalizeContext({
            messages: [
              { role: "user", content: "上一轮", timestamp: 0 },
              {
                ...fauxAssistantMessage("上一轮回答"),
                api: protocol,
                provider: req.model.provider,
                model: record.id,
                thinkingLevel: "low",
                providerThinkingLevel: "low",
              },
              { role: "user", content: "继续", timestamp: 1 },
            ],
          }),
        );
        const list = payload[protocol === "anthropic-messages" ? "messages" : "input"] as unknown[];
        const efforts = list.filter(is_json_record).flatMap((m) => {
          const cfg =
            protocol === "anthropic-messages"
              ? m["output_config"]
              : m["type"] === "configuration_update"
                ? m["reasoning"]
                : undefined;
          return is_json_record(cfg) ? [cfg["effort"]] : [];
        });
        expect(efforts).toEqual(markers ? ["low", "high"] : []);
        if (level === "DEFAULT") {
          expect(payload).not.toHaveProperty("reasoning");
          expect(payload).not.toHaveProperty("output_config.effort");
        } else if (!markers) expect(payload).toHaveProperty("reasoning.effort", "low");
      }
    },
  );
});
