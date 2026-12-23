import { describe, expect, it } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { NO_KEY_REQUIRED } from "../../domain/model";
import {
  read_model_request_snapshot,
  requires_jpeg_request_images,
  resolve_one_shot_generation_options,
} from "./llm-request";

const IDENTITY = { user_agent: "test" };

/** 只提供调用方没有覆盖的请求默认值。 */
function create_model(overrides: JsonRecord = {}): JsonRecord {
  return {
    protocol: "openai-completions",
    api_key: "key",
    api_url: "https://example.com/v1",
    threshold: { output_token_limit: 4096 },
    ...overrides,
  };
}

describe("LLM 请求策略", () => {
  it("按 Vertex、ACP 与 ChatGPT OAuth 协议约束校验凭据、地址与禁用字段", () => {
    for (const bad_key of ["", NO_KEY_REQUIRED, "gcp-vertex-credentials", "<API_KEY>"]) {
      expect(() =>
        read_model_request_snapshot(
          create_model({
            protocol: "google-vertex",
            api_url: "https://aiplatform.googleapis.com/v1",
            model_id: "gemini-test",
            api_key: bad_key,
          }),
          IDENTITY,
        ),
      ).toThrow("Vertex requires an API Key");
    }

    expect(
      read_model_request_snapshot(
        create_model({
          protocol: "google-vertex",
          api_url:
            "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1",
          model_id: "gemini-test",
          api_key: "one",
        }),
        IDENTITY,
      ),
    ).toMatchObject({
      model_id: "gemini-test",
      api_key: "one",
      endpoint: {
        base_url:
          "https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1",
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
        IDENTITY,
      ),
    ).toThrow("different projects or locations");

    // ACP 丢弃 HTTP 地址、凭据与扩展
    expect(
      read_model_request_snapshot(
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
        IDENTITY,
      ),
    ).toMatchObject({
      api_key: NO_KEY_REQUIRED,
      headers: {},
      extra_body: {},
      endpoint: { base_url: "" },
    });

    // OAuth 固定官方地址并拒绝保留头和自定义采样
    const oauth = {
      provider: "chatgpt",
      protocol: "openai-responses",
      api_url: "https://other.test/v1",
    };
    expect(read_model_request_snapshot(oauth, IDENTITY).endpoint.base_url).toBe(
      "https://api.openai.com/v1",
    );
    expect(() =>
      read_model_request_snapshot(
        {
          ...oauth,
          request: { extra_headers_custom_enable: true, extra_headers: { AUTHORIZATION: "x" } },
        },
        IDENTITY,
      ),
    ).toThrow();
    expect(() =>
      read_model_request_snapshot(
        { ...oauth, generation: { temperature_custom_enable: true, temperature: 0.5 } },
        IDENTITY,
      ),
    ).toThrow("Unsupported field: temperature");
  });

  it("规范化快照与扩展开关，请求头按大小写不敏感覆盖产品 UA", () => {
    expect(
      read_model_request_snapshot(
        create_model({
          api_key: " key-1 ",
          api_url: "https://example.com/v1/chat/completions",
          request: {
            extra_headers_custom_enable: true,
            extra_headers: { "X-Test": "yes", "user-agent": "Custom/1" },
            extra_body_custom_enable: true,
            extra_body: { custom: true },
            speed_level: "FAST",
          },
        }),
        IDENTITY,
      ),
    ).toMatchObject({
      api_key: "key-1",
      endpoint: { base_url: "https://example.com/v1", error: null },
      headers: { "User-Agent": "Custom/1", "x-test": "yes" },
      extra_body: { custom: true },
      speed_level: "DEFAULT",
    });

    const disabled = read_model_request_snapshot(
      create_model({
        request: {
          extra_headers_custom_enable: false,
          extra_headers: { "x-opencode-session": "manual" },
          extra_body_custom_enable: false,
          extra_body: { custom: true },
        },
      }),
      IDENTITY,
    );
    expect(disabled.headers).toEqual({ "User-Agent": IDENTITY.user_agent });
    expect(disabled.extra_body).toEqual({});
  });

  it("OneShot 生成选项按协议处理温度、top_p、输出上限与 Anthropic 思考意图", () => {
    expect(
      resolve_one_shot_generation_options(
        read_model_request_snapshot(
          create_model({
            generation: {
              temperature_custom_enable: true,
              temperature: 0.3,
              top_p_custom_enable: true,
              top_p: 0.8,
            },
            threshold: { output_token_limit: 0 },
          }),
          IDENTITY,
        ),
      ),
    ).toEqual({ temperature: 0.3, samplingParams: { top_p: 0.8 } });

    expect(
      resolve_one_shot_generation_options(
        read_model_request_snapshot(
          create_model({ threshold: { output_token_limit: -1 } }),
          IDENTITY,
        ),
      ),
    ).toEqual({});

    for (const level of ["DEFAULT", "OFF", "HIGH"] as const) {
      const opts = resolve_one_shot_generation_options(
        read_model_request_snapshot(
          create_model({
            protocol: "anthropic-messages",
            thinking: { level },
            generation: { temperature_custom_enable: true, temperature: 0.3 },
          }),
          IDENTITY,
        ),
      );
      expect(opts.maxTokens).toBe(4096);
      if (level === "HIGH") expect(opts).not.toHaveProperty("temperature");
      else expect(opts.temperature).toBe(0.3);
    }
  });

  it("仅命中 Vercel 供应商标识或官方网关主机时要求发送 JPEG 图片", () => {
    expect(
      requires_jpeg_request_images({
        provider: "vercel-ai-gateway",
        baseUrl: "https://proxy.example/v1",
      }),
    ).toBe(true);
    expect(
      requires_jpeg_request_images({
        provider: "openai-compatible",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
      }),
    ).toBe(true);
    expect(
      requires_jpeg_request_images({
        provider: "openai-compatible",
        baseUrl: "https://ai-gateway.vercel.sh.example/v1",
      }),
    ).toBe(false);
  });
});
