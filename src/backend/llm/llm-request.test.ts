import { NO_KEY_REQUIRED } from "../../domain/model";
import { describe, expect, it } from "vitest";

import type { JsonRecord } from "../../domain/json";
import {
  read_model_request_snapshot,
  resolve_one_shot_generation_options,
  build_request_headers,
} from "./llm-request";

const TEST_USER_AGENT = "LinguaGacha/v1.2.3 (https://github.com/neavo/LinguaGacha)";
const TEST_REQUEST_IDENTITY = { user_agent: TEST_USER_AGENT, session_id: "test-session" };

describe("LLM 请求策略", () => {
  it.each(["", NO_KEY_REQUIRED, "gcp-vertex-credentials", "<API_KEY>"])(
    "Vertex 拒绝可能进入 ADC 的凭据 %s",
    (api_key) => {
      expect(() =>
        read_model_request_snapshot(
          create_model({
            protocol: "google-vertex",
            api_url: "https://aiplatform.googleapis.com/v1",
            model_id: "gemini-test",
            api_key,
          }),
          TEST_REQUEST_IDENTITY,
        ),
      ).toThrow("Vertex requires an API Key");
    },
  );

  it("ACP 请求快照丢弃 HTTP 地址、凭据与扩展字段", () => {
    const snapshot = read_model_request_snapshot(
      create_model({
        provider: "antigravity",
        protocol: "antigravity-acp",
        api_url: "https://unused.test",
        api_key: "secret",
        request: {
          extra_headers_custom_enable: true,
          extra_headers: { Authorization: "secret" },
          extra_body_custom_enable: true,
          extra_body: { stream: false },
        },
      }),
      TEST_REQUEST_IDENTITY,
    );
    expect(snapshot).toMatchObject({
      api_key: NO_KEY_REQUIRED,
      headers: {},
      extra_body: {},
      endpoint: { base_url: "" },
    });
  });
  it("Vertex 冻结请求资源并保留配置身份与凭据", () => {
    const snapshot = read_model_request_snapshot(
      create_model({
        protocol: "google-vertex",
        api_url:
          "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1",
        model_id: "gemini-test",
        api_key: "one",
      }),
      TEST_REQUEST_IDENTITY,
    );
    expect(snapshot).toMatchObject({
      model_id: "gemini-test",
      api_key: "one",
      endpoint: {
        base_url:
          "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1",
        model_id: "gemini-test",
      },
    });
    expect(() =>
      read_model_request_snapshot(
        create_model({
          protocol: "google-vertex",
          api_url: "https://aiplatform.googleapis.com/v1/projects/demo/locations/global",
          model_id: "projects/other/locations/global/publishers/google/models/gemini-test",
          api_key: "key",
        }),
        TEST_REQUEST_IDENTITY,
      ),
    ).toThrow("different projects or locations");
  });
  it("OAuth 固定官方地址并拒绝保留认证头与自定义采样参数", () => {
    const identity = { user_agent: "test", session_id: "run" };
    const model = {
      provider: "chatgpt",
      protocol: "openai-responses",
      api_url: "https://other.test/v1",
    };
    expect(read_model_request_snapshot(model, identity).endpoint.base_url).toBe(
      "https://api.openai.com/v1",
    );
    expect(() =>
      read_model_request_snapshot(
        {
          ...model,
          request: { extra_headers_custom_enable: true, extra_headers: { AUTHORIZATION: "other" } },
        },
        identity,
      ),
    ).toThrow();
    expect(() =>
      read_model_request_snapshot(
        {
          ...model,
          generation: { temperature_custom_enable: true, temperature: 0.5 },
        },
        identity,
      ),
    ).toThrow("Unsupported field: temperature");
  });

  it("把模型配置收窄为共享请求快照并执行规范化转换", () => {
    const snapshot = read_model_request_snapshot(
      create_model({
        protocol: "openai-completions",
        api_key: " key-1 ",
        api_url: "https://example.com/v1/chat/completions",
        request: {
          extra_headers_custom_enable: true,
          extra_headers: { "X-Test": "yes" },
          extra_body_custom_enable: true,
          extra_body: { custom: true },
          speed_level: "FAST",
        },
      }),
      TEST_REQUEST_IDENTITY,
    );

    expect(snapshot).toMatchObject({
      api_key: "key-1",
      endpoint: { base_url: "https://example.com/v1", error: null },
      headers: { "User-Agent": TEST_USER_AGENT, "x-test": "yes" },
      speed_level: "DEFAULT",
    });
  });

  it("关闭的扩展配置不进入请求策略", () => {
    const snapshot = read_model_request_snapshot(
      create_model({
        api_url: "https://opencode.ai/zen/go/v1",
        request: {
          extra_headers_custom_enable: false,
          extra_headers: { "x-opencode-session": "manual-session" },
          extra_body_custom_enable: false,
          extra_body: { custom: true },
        },
      }),
      TEST_REQUEST_IDENTITY,
    );
    expect(snapshot.headers).toEqual({
      "User-Agent": TEST_USER_AGENT,
    });
    expect(snapshot.extra_body).toEqual({});
  });

  it("OneShot 传递自定义温度并区分自动与显式输出上限", () => {
    const openai = read_model_request_snapshot(
      create_model({
        generation: { temperature_custom_enable: true, temperature: 0.3 },
        threshold: { output_token_limit: 0 },
      }),
      TEST_REQUEST_IDENTITY,
    );
    const anthropic_explicit = read_model_request_snapshot(
      create_model({ protocol: "anthropic-messages" }),
      TEST_REQUEST_IDENTITY,
    );
    const missing_limit = read_model_request_snapshot(
      create_model({ threshold: {} }),
      TEST_REQUEST_IDENTITY,
    );
    const negative_limit = read_model_request_snapshot(
      create_model({ threshold: { output_token_limit: -1 } }),
      TEST_REQUEST_IDENTITY,
    );

    expect(resolve_one_shot_generation_options(openai)).toEqual({ temperature: 0.3 });
    expect(resolve_one_shot_generation_options(anthropic_explicit)).toEqual({ maxTokens: 4096 });
    expect(resolve_one_shot_generation_options(missing_limit)).toEqual({});
    expect(resolve_one_shot_generation_options(negative_limit)).toEqual({});
  });

  it("用户请求头按大小写不敏感覆盖产品身份", () => {
    expect(
      build_request_headers(TEST_USER_AGENT, {
        "X-OpenCode-Session": "manual-session",
        "user-agent": "Custom/1",
      }),
    ).toEqual({ "User-Agent": "Custom/1", "x-opencode-session": "manual-session" });
  });

  it.each([true, false])("OpenAI 按启用状态 %s 通过正式选项传递 top_p", (enabled) => {
    const snapshot = read_model_request_snapshot(
      create_model({ generation: { top_p_custom_enable: enabled, top_p: 0.8 } }),
      TEST_REQUEST_IDENTITY,
    );
    expect(resolve_one_shot_generation_options(snapshot).samplingParams).toEqual(
      enabled ? { top_p: 0.8 } : undefined,
    );
  });
  it.each(["DEFAULT", "OFF", "HIGH"] as const)("Anthropic %s 根据显式思考意图处理温度", (level) => {
    const snapshot = read_model_request_snapshot(
      create_model({
        protocol: "anthropic-messages",
        thinking: { level },
        generation: { temperature_custom_enable: true, temperature: 0.3 },
      }),
      TEST_REQUEST_IDENTITY,
    );
    const options = resolve_one_shot_generation_options(snapshot);
    if (level === "HIGH") expect(options).not.toHaveProperty("temperature");
    else expect(options.temperature).toBe(0.3);
  });
});

/** 模型配置夹具保留原始 JSON 形状，由生产入口收窄。 */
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
