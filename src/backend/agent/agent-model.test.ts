import { normalizeContext, type ProviderStreams } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { createModels } from "@earendil-works/pi-ai/models";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { normalize_model_config, type ModelProtocol } from "../../domain/model";
import { providers } from "../../test/model-provider-fixture";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { create_pi_model_index, type PiCatalogModel } from "../llm/pi-model-index";
import {
  register_agent_model,
  resolve_agent_batch_model,
  resolve_agent_model,
  resolve_agent_model_binding,
} from "./agent-model";

const catalog = create_pi_model_catalog_fixture([
  {
    id: "fixture-model",
    provider: "openai",
    api: "openai-completions",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 16_000,
  },
]);
const empty_catalog = create_pi_model_catalog_fixture([]);

const api_mocks = vi.hoisted(() => ({
  streamSimple: vi.fn<ProviderStreams["streamSimple"]>(() => ({}) as never),
}));
vi.mock("@earendil-works/pi-ai/api/openai-completions.lazy", () => ({
  openAICompletionsApi: () => ({ streamSimple: api_mocks.streamSimple }),
}));

const UA = "LinguaGacha/Test";
const ID = { user_agent: UA };
const sse = (items: unknown[], suffix = "") =>
  new Response(items.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("") + suffix, {
    headers: { "content-type": "text/event-stream" },
  });

beforeEach(() => api_mocks.streamSimple.mockClear());

describe("Agent 模型注册与适配器", () => {
  it("Vertex 与 Mistral 真实适配器正确编码地址、凭据、思考块与工具调用 ID", async () => {
    // 1. Vertex URL & x-goog-api-key
    const v_rt = createModels();
    const v_res = register_agent_model(
      v_rt,
      build_config("google-vertex", {
        provider: "google-vertex",
        api_url: "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
        model_id: "gemini-fixture",
        api_key: "k1",
      }),
      ID,
      empty_catalog,
      providers,
    );
    const v_fetch = vi.fn<typeof fetch>(async () =>
      Response.json({ error: { message: "unavail" } }, { status: 403 }),
    );
    vi.stubGlobal("fetch", v_fetch);
    const v_out = await v_rt
      .streamSimple(
        v_res.model,
        { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        { maxRetries: 0 },
      )
      .result();
    expect(v_out.stopReason).toBe("error");
    const v_req = new Request(...v_fetch.mock.calls[0]!);
    expect(v_req.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-fixture:streamGenerateContent?alt=sse",
    );
    expect(v_req.headers.get("x-goog-api-key")).toBe("k1");

    // 2. Mistral Chat thinking & toolCall/toolResult ID roundtrip
    const m_rt = createModels();
    const m_res = register_agent_model(
      m_rt,
      build_config("openai-completions", {
        provider: "mistral",
        protocol: "mistral-conversations",
        api_url: "https://api.mistral.ai/v1",
        model_id: "fixture-model",
        request: {
          extra_body_custom_enable: true,
          extra_body: { max_tokens: 1024, reasoning_effort: "low" },
        },
      }),
      ID,
      catalog,
      providers,
    );
    const thinking = { type: "thinking", thinking: [{ type: "text", text: "先查资料" }] };
    const call_id = "Abcd12345";
    const m_fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        sse(
          [
            { choices: [{ delta: { content: [thinking] }, finish_reason: null }] },
            {
              choices: [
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
              ],
            },
          ],
          "data: [DONE]\n\n",
        ),
      )
      .mockResolvedValueOnce(Response.json({}, { status: 400 }));
    const user = { role: "user" as const, content: "查资料", timestamp: 0 };
    const opts = { fetch: m_fetch, reasoning: "max" as const, maxRetries: 0 };
    const first = await m_rt.streamSimple(m_res.model, { messages: [user] }, opts).result();
    expect(first.content).toMatchObject([
      { type: "thinking", thinking: "先查资料" },
      { type: "toolCall", id: call_id },
    ]);
    await m_rt
      .streamSimple(
        m_res.model,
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
        opts,
      )
      .result();
    const m_req = new Request(...m_fetch.mock.calls[1]!);
    expect(m_req.url).toBe("https://api.mistral.ai/v1/chat/completions");
    const payload = await m_req.json();
    expect(payload).toMatchObject({
      max_tokens: 1024,
      reasoning_effort: "low",
      messages: [
        { role: "user" },
        { role: "assistant", content: [thinking] },
        { role: "tool", tool_call_id: call_id },
      ],
    });
    expect(payload).not.toHaveProperty("store");
  });

  it("ChatGPT 订阅共享错误映射重试边界，OAuth 覆盖旧凭据并保留工具 namespace", async () => {
    for (const [status, code, retryable] of [
      [429, "subscription_sharing_usage_limit_exceeded", false],
      [503, "subscription_sharing_usage_unavailable", true],
      [403, "subscription_sharing_user_not_eligible", false],
    ] as const) {
      const rt = createModels();
      const res = register_agent_model(
        rt,
        build_config("openai-responses", {
          provider: "chatgpt",
          api_url: "https://api.openai.com/v1",
        }),
        ID,
        catalog,
        providers,
        {
          bind: () => "session",
          resolve: async () => ({ apiKey: "token" }),
        },
      );
      const msg = await rt
        .streamSimple(
          res.model,
          { messages: [{ role: "user", content: "t", timestamp: 0 }] },
          {
            fetch: async () => Response.json({ error: { code, message: "msg" } }, { status }),
            maxRetries: 0,
          },
        )
        .result();
      expect(msg.errorMessage).toContain(code);
      expect(isRetryableAssistantError(msg)).toBe(retryable);
    }

    const rt = createModels();
    let token = "t1";
    const resolve = vi.fn(async () => ({ apiKey: token }));
    const res = register_agent_model(
      rt,
      build_config("openai-responses", {
        provider: "chatgpt",
        api_url: "https://api.openai.com/v1",
      }),
      ID,
      catalog,
      providers,
      {
        bind: () => "bound",
        resolve,
      },
    );
    const bodies: Record<string, unknown>[] = [];
    const headers: Headers[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const req = new Request(input, init);
      headers.push(req.headers);
      bodies.push((await req.json()) as Record<string, unknown>);
      const call = {
        type: "function_call",
        id: "fc_1",
        call_id: "c1",
        name: "tr",
        namespace: "linguagacha",
        arguments: "{}",
        status: "completed",
      };
      return sse([
        { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item: call },
        {
          type: "response.completed",
          response: {
            id: "r1",
            status: "completed",
            output: [call],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]);
    });
    const user = { role: "user" as const, content: "tr", timestamp: 0 };
    const first = await rt
      .streamSimple(
        res.model,
        {
          messages: [user],
          tools: [
            { name: "tr", description: "Tr", parameters: { type: "object", properties: {} } },
          ],
        },
        { fetch, apiKey: "stale", maxRetries: 0 },
      )
      .result();
    expect(bodies[0]?.["tools"]).toMatchObject([{ type: "namespace", name: "linguagacha" }]);
    token = "t2";
    const call_id = first.content[0]?.type === "toolCall" ? first.content[0].id : "";
    await rt
      .streamSimple(
        res.model,
        {
          messages: [
            user,
            first,
            {
              role: "toolResult",
              toolCallId: call_id,
              toolName: "tr",
              content: [{ type: "text", text: "ok" }],
              isError: false,
              timestamp: 1,
            },
          ],
        },
        { fetch, apiKey: "stale", maxRetries: 0 },
      )
      .result();
    expect(headers.map((h) => h.get("authorization"))).toEqual(["Bearer t1", "Bearer t2"]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(bodies[1]?.["input"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "function_call", namespace: "linguagacha" }),
      ]),
    );
  });

  it("注册统一模型与请求策略：覆盖头转换、容量更新、关闭映射、未知模型禁用扩展与 DEFAULT 清除", async () => {
    // 实际发出的会话头来自当前分支，SDK 注入值不能替换产品身份。
    const { openAICompletionsApi } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/api/openai-completions.lazy")
    >("@earendil-works/pi-ai/api/openai-completions.lazy");
    api_mocks.streamSimple.mockImplementationOnce(openAICompletionsApi().streamSimple);
    const rt_real = createModels();
    const real_res = register_agent_model(
      rt_real,
      build_config("openai-completions", {
        provider: "opencode-go",
        api_url: "https://proxy.example/v1",
      }),
      ID,
      catalog,
      providers,
    );
    const mock_fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { message: "fake" } }, { status: 400 }),
    );
    await rt_real
      .streamSimple(
        real_res.model,
        { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
        {
          fetch: mock_fetch,
          maxRetries: 0,
          sessionId: "sdk-summary",
          headers: { "x-opencode-session": "stale", "User-Agent": "pi" },
        },
      )
      .result();
    const h = new Request(...mock_fetch.mock.calls[0]!).headers;
    expect(h.get("x-opencode-session")).toBe("sdk-summary");
    expect(h.get("user-agent")).toBe(UA);

    // 2. 自定义头/体强制策略、重注册容量、显式关闭映射、未知模型与 DEFAULT 清除。
    const rt = createModels();
    const res = register_agent_model(
      rt,
      build_config("openai-completions", {
        api_key: " secret-1 ",
        api_url: "https://opencode.ai/zen/v1",
        model_id: "fixture-model",
        request: {
          extra_headers_custom_enable: true,
          extra_headers: { "X-Test": "yes" },
          extra_body_custom_enable: true,
          extra_body: { max_tokens: 123, reasoning_effort: "high" },
        },
        generation: { temperature_custom_enable: true, temperature: 0.2 },
      }),
      ID,
      catalog,
      providers,
    );
    void rt.getProvider(res.model.provider)!.streamSimple!(
      res.model,
      normalizeContext({ messages: [] }),
      {
        reasoning: "high",
        sessionId: "agent-branch",
        headers: { "X-SDK-Injected": "yes" },
      },
    );
    const opts = api_mocks.streamSimple.mock.calls.at(-1)![2]!;
    expect(opts).toMatchObject({
      apiKey: "secret-1",
      headers: { "User-Agent": UA, "x-test": "yes", "x-opencode-session": "agent-branch" },
    });
    expect(opts.headers).not.toHaveProperty("X-SDK-Injected");
    expect(opts).not.toHaveProperty("temperature");
    expect(
      await opts.onPayload!({ messages: [], reasoning_effort: "medium" }, res.model),
    ).toMatchObject({ max_tokens: 123, reasoning_effort: "high" });

    expect(
      register_agent_model(
        rt,
        build_config("openai-completions", {
          agent: { context_window: 400_000, max_output_tokens: 50_000 },
        }),
        ID,
        catalog,
        providers,
      ).model,
    ).toMatchObject({ contextWindow: 400_000, maxTokens: 50_000 });

    const entry: PiCatalogModel = {
      provider: "openai",
      id: "fixture-model",
      api: "openai-responses",
      reasoning: true,
      contextWindow: 128_000,
      maxTokens: 16_000,
      thinkingLevelMap: { off: "none" },
    };
    expect(
      register_agent_model(
        createModels(),
        build_config("openai-responses", { provider: "openai", model_id: entry.id }),
        ID,
        create_pi_model_catalog_fixture([entry]),
        providers,
      ).model.thinkingLevelMap,
    ).toEqual({ off: "none" });

    const u_rt = createModels();
    const unknown = register_agent_model(
      u_rt,
      build_config("openai-completions", {
        model_id: "unknown",
        thinking: { level: "HIGH" },
        request: {
          extra_headers_custom_enable: false,
          extra_headers: { "X-Off": "1" },
          extra_body_custom_enable: false,
          extra_body: { k: 1 },
        },
      }),
      ID,
      catalog,
      providers,
    );
    expect([unknown.model.reasoning, unknown.thinkingLevel]).toEqual([false, "off"]);
    void u_rt.getProvider(unknown.model.provider)!.streamSimple!(
      unknown.model,
      normalizeContext({ messages: [] }),
    );
    expect(api_mocks.streamSimple.mock.calls.at(-1)![2]!.headers).toEqual({ "User-Agent": UA });
    expect(
      await api_mocks.streamSimple.mock.calls.at(-1)![2]!.onPayload!(
        { messages: [] },
        unknown.model,
      ),
    ).toEqual({ messages: [] });

    const d_rt = createModels();
    const def = register_agent_model(
      d_rt,
      build_config("openai-completions", { thinking: { level: "DEFAULT" } }),
      ID,
      catalog,
      providers,
    );
    void d_rt.getProvider(def.model.provider)!.streamSimple!(
      def.model,
      normalizeContext({ messages: [] }),
      { reasoning: "high" },
    );
    expect(
      await api_mocks.streamSimple.mock.calls.at(-1)![2]!.onPayload!(
        { messages: [], reasoning: { effort: "high" } },
        def.model,
      ),
    ).toEqual({ messages: [] });
  });
  it("对话保留模型与等级，连接和容量取最新配置，条目删除后回退全局主控", () => {
    const config = {
      model_selection: { agent: "global-model" },
      providers: [
        {
          id: "prov-1",
          provider: "openai",
          name: "OpenAI",
          protocol: "openai-responses",
          api_url: "https://updated.example.test",
          api_key: "fresh-key",
          models: [
            {
              id: "bound-model",
              model_id: "fixture-model",
              agent: { context_window: 192_000, max_output_tokens: 24_000 },
              thinking: { level: "HIGH" },
            },
            {
              id: "global-model",
              model_id: "global-fixture",
              thinking: { level: "OFF" },
            },
          ],
        },
      ],
    };

    const bound = register_agent_model(
      createModels(),
      config,
      ID,
      catalog,
      providers,
      undefined,
      undefined,
      { id: "bound-model", thinkingLevel: "LOW" },
    );
    expect(bound.model).toMatchObject({ contextWindow: 192_000, maxTokens: 24_000 });
    expect(bound.model_config).toMatchObject({
      id: "bound-model",
      api_url: "https://updated.example.test",
      api_key: "fresh-key",
      thinking: { level: "LOW" },
    });

    // 绑定模型已删除时回退全局默认主控模型，未知模型按能力表校正思考等级。
    const fallback = register_agent_model(
      createModels(),
      config,
      ID,
      catalog,
      providers,
      undefined,
      undefined,
      { id: "deleted-model", thinkingLevel: "HIGH" },
    );
    expect(fallback.model_config.id).toBe("global-model");
    expect(fallback.model_config.thinking.level).toBe("DEFAULT");

    // 绑定请求：点选当前已绑模型且省略等级时保留当前对话等级；换模型省略等级则取目标默认并按能力表裁剪。
    const same = resolve_agent_model_binding(
      { entry_id: "bound-model" },
      config,
      catalog.read(),
      providers,
      { id: "bound-model", thinkingLevel: "LOW" },
    );
    expect(same.binding).toEqual({ id: "bound-model", thinkingLevel: "LOW" });
    const switched = resolve_agent_model_binding(
      { entry_id: "global-model" },
      config,
      catalog.read(),
      providers,
      { id: "bound-model", thinkingLevel: "LOW" },
    );
    expect(switched.binding).toEqual({ id: "global-model", thinkingLevel: "DEFAULT" });
    expect(() =>
      resolve_agent_model_binding(
        { entry_id: "global-model", thinking_level: "HIGH" },
        config,
        catalog.read(),
        providers,
        null,
      ),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  });
});

describe("Agent 用途模型与批量降级解析", () => {
  it("resolve_agent_model 区分生效与保存配置并深拷贝隔离，resolve_agent_batch_model 按能力表降级且缺失抛错", () => {
    const active = normalize_model_config(
      {
        provider: "openai",
        protocol: "openai-responses",
        model_id: "fixture-model",
        thinking: { level: "HIGH" },
      },
      "a",
    );
    const make_cfg = () => ({
      model_selection: {
        agent: "b",
        agent_batch_translation: "a" as string | null,
        agent_media: null as string | null,
      },
      providers: [
        {
          id: "prov-a",
          provider: "openai",
          name: "OpenAI",
          protocol: "openai-responses",
          api_url: "https://example.test",
          api_key: "key",
          models: [
            {
              id: "a",
              model_id: "saved",
              thinking: { level: "HIGH" },
              request: { extra_body: { meta: { tag: "orig" } } },
            },
          ],
        },
      ],
    });
    const cfg = make_cfg();
    expect(resolve_agent_model(cfg, active, "agent", providers)!.model_id).toBe("fixture-model");
    expect(resolve_agent_model(cfg, active, "batch_translation", providers)!.model_id).toBe(
      "saved",
    );
    expect(resolve_agent_model(cfg, active, "media", providers)!.model_id).toBe("fixture-model");
    cfg.model_selection.agent_media = "a";
    const media = resolve_agent_model(cfg, active, "media", providers)!;
    (media.request.extra_body["meta"] as JsonRecord)["tag"] = "mutated";
    expect(cfg.providers[0]!.models[0]!.request.extra_body.meta.tag).toBe("orig");
    cfg.model_selection.agent_media = "missing";
    expect(resolve_agent_model(cfg, active, "media", providers)).toBeNull();

    // 批量降级：支持 off→OFF、仅支持 low→LOW、downgrade=false→HIGH；缺失目录沿用配置，缺失固定选择报错。
    const c_model = (off: boolean): PiCatalogModel => ({
      id: "fixture-model",
      api: "openai-responses",
      provider: "openai",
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
    for (const { off, downgrade, expected } of [
      { off: true, downgrade: true, expected: "OFF" },
      { off: false, downgrade: true, expected: "LOW" },
      { off: true, downgrade: false, expected: "HIGH" },
    ]) {
      const c = make_cfg();
      const orig = structuredClone(c);
      expect(
        resolve_agent_batch_model(
          c,
          active,
          "agent",
          create_pi_model_index([c_model(off)]),
          downgrade,
          providers,
        ).thinking.level,
      ).toBe(expected);
      expect(c).toEqual(orig);
    }
    for (const usage of ["batch_translation", "media"] as const) {
      const c = make_cfg();
      c.model_selection.agent_batch_translation = null;
      expect(
        resolve_agent_batch_model(c, active, usage, empty_catalog.read(), true, providers),
      ).toEqual(active);
      c.model_selection[usage === "media" ? "agent_media" : "agent_batch_translation"] = "missing";
      expect(() =>
        resolve_agent_batch_model(c, active, usage, empty_catalog.read(), true, providers),
      ).toThrow(expect.objectContaining({ code: "model.not_found" }));
    }

    // `fallback_dedicated_translation` 仅在 `batch_translation` 命中专用翻译模型时回退主控并按主控降级。
    const dedicated_cfg: JsonRecord = {
      model_selection: { agent: "a", agent_batch_translation: "sakura-1", agent_media: null },
      providers: [
        {
          id: "prov-sakura",
          provider: "sakura",
          name: "Sakura",
          protocol: "openai-completions",
          api_url: "http://127.0.0.1:8080/v1",
          api_key: "",
          models: [{ id: "sakura-1", model_id: "sakura-14b", thinking: { level: "OFF" } }],
        },
        {
          id: "prov-general",
          provider: "openai",
          name: "OpenAI",
          protocol: "openai-responses",
          api_url: "https://example.test",
          api_key: "key",
          models: [{ id: "general-1", model_id: "fixture-model", thinking: { level: "HIGH" } }],
        },
      ],
    };
    const fallback_index = create_pi_model_index([c_model(true)]);
    const fallback_result = resolve_agent_batch_model(
      dedicated_cfg,
      active,
      "batch_translation",
      fallback_index,
      true,
      providers,
      undefined,
      { fallback_dedicated_translation: true },
    );
    expect(fallback_result).toMatchObject({
      id: "a",
      model_id: "fixture-model",
      thinking: { level: "OFF" },
    });
    // 未开启回退（如 `batch_item_translation`）时保留专用翻译模型不变。
    const kept_dedicated = resolve_agent_batch_model(
      dedicated_cfg,
      active,
      "batch_translation",
      fallback_index,
      true,
      providers,
    );
    expect(kept_dedicated).toMatchObject({ id: "sakura-1", provider: "sakura" });
    // 普通翻译子模型开启回退时仍保留翻译槽位并正确降级。
    (dedicated_cfg["model_selection"] as JsonRecord)["agent_batch_translation"] = "general-1";
    const kept_general = resolve_agent_batch_model(
      dedicated_cfg,
      active,
      "batch_translation",
      fallback_index,
      true,
      providers,
      undefined,
      { fallback_dedicated_translation: true },
    );
    expect(kept_general).toMatchObject({ id: "general-1", thinking: { level: "OFF" } });
  });
});

/** 将用例参数放回供应商和模型各自的配置层，复用正式解析入口。 */
function build_config(protocol: ModelProtocol, overrides: JsonRecord = {}): JsonRecord {
  const {
    provider = "custom",
    name = "Test",
    api_url = "https://example.test/v1/chat/completions/",
    api_key = "secret",
    protocol: p = protocol,
    request: raw_req,
    ...rest
  } = overrides;
  const req = (raw_req ?? {}) as JsonRecord;
  return {
    model_selection: { agent: "active" },
    providers: [
      {
        id: provider === "chatgpt" || provider === "antigravity" ? provider : "prov-active",
        provider,
        name,
        protocol: p,
        api_url,
        api_key,
        models: [
          {
            id: "active",
            model_id: "test-model",
            request: {
              speed_level: req["speed_level"] ?? "DEFAULT",
              extra_headers: (req["extra_headers"] as JsonRecord | undefined) ?? {},
              extra_headers_custom_enable: Boolean(req["extra_headers_custom_enable"]),
              extra_body: (req["extra_body"] as JsonRecord | undefined) ?? {},
              extra_body_custom_enable: Boolean(req["extra_body_custom_enable"]),
            },
            thinking: { level: "OFF" },
            generation: {},
            threshold: { input_token_limit: 4096, output_token_limit: 1024 },
            ...rest,
          },
        ],
      },
    ],
  };
}
