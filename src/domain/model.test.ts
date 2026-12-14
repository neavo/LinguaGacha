import { describe, expect, it } from "vitest";
import {
  adjust_model_thinking_level,
  normalize_model_config,
  normalize_model_selection,
  normalize_provider_config,
  type ProviderRule,
} from "./model";

it("保留可用思考等级，失效时优先降档且不自动关闭思考", () => {
  expect(adjust_model_thinking_level("HIGH", ["LOW", "HIGH"])).toBe("HIGH");
  expect(adjust_model_thinking_level("HIGH", ["LOW", "MEDIUM", "MAX"])).toBe("MEDIUM");
  expect(adjust_model_thinking_level("LOW", ["DEFAULT", "OFF", "HIGH"])).toBe("HIGH");
  expect(adjust_model_thinking_level("HIGH", ["DEFAULT"])).toBe("DEFAULT");
});

const TEST_RULE: ProviderRule = {
  provider_id: "custom",
  provider_id_pi: "",
  name: "Custom",
  name_zh: "自定义",
  order: 1,
  group: "llm_user",
  auth: "key",
  protocol: "openai-completions",
  urls: { "openai-completions": "https://api.example.test/v1" },
  api_key: "no_key_required",
  model_id: "default-model",
  thinking: { level: "DEFAULT" },
  threshold: {
    input_token_limit: 768,
    output_token_limit: 4096,
    rpm_limit: 0,
    concurrency_limit: 0,
  },
};

describe("模型配置", () => {
  it("归一模型与选择配置、丢弃未知扩展键，空用途跟随默认策略", () => {
    const model = normalize_model_config(
      {
        provider_name: "Demo Provider",
        request: {
          unknown: true,
          extra_headers: { "X-Trace": "1" },
          extra_headers_custom_enable: 1,
        },
        threshold: { output_token_limit: "invalid", concurrency_limit: "2" },
        thinking: { level: "unknown" },
        agent: { context_window: 288_000, max_output_tokens: 32_000 },
        generation: {
          temperature: 0.1,
          top_p: false,
          top_p_custom_enable: true,
          presence_penalty: 0.4,
        },
      },
      "generated-id",
    );
    expect(model).toMatchObject({
      id: "generated-id",
      provider_name: "Demo Provider",
      request: { extra_headers: { "X-Trace": "1" }, extra_headers_custom_enable: true },
      threshold: { concurrency_limit: 2, output_token_limit: 0 },
      thinking: { level: "OFF" },
      generation: { temperature: 0.1, top_p_custom_enable: true },
      agent: { context_window: 288_000, max_output_tokens: 32_000 },
    });
    expect(model.request).not.toHaveProperty("unknown");
    expect(model.generation).not.toHaveProperty("presence_penalty");

    expect(
      normalize_model_selection({
        agent_media: " media-model ",
        agent: "agent-model",
        unknown: "ignored",
      }),
    ).toEqual({
      agent: "agent-model",
      agent_batch_translation: null,
      agent_search: null,
      agent_media: "media-model",
    });
  });

  it("供应商去重 model_id、空列表补默认模型，ACP 供应商清零自定义请求与限流开关", () => {
    let seq = 0;
    const next_id = () => `id-${++seq}`;
    const deduped = normalize_provider_config(
      {
        id: "p1",
        models: [
          { id: "m1", model_id: "gpt-4.1" },
          { id: "m2", model_id: "gpt-4.1" },
          { id: "m3", model_id: "gpt-4.1-mini" },
        ],
      },
      TEST_RULE,
      next_id,
    );
    expect(deduped.models.map((m) => [m.id, m.model_id])).toEqual([
      ["m1", "gpt-4.1"],
      ["m3", "gpt-4.1-mini"],
    ]);
    expect(normalize_provider_config({ models: [] }, TEST_RULE, next_id).models[0]?.model_id).toBe(
      "default-model",
    );

    const acp = normalize_provider_config(
      {
        id: "antigravity",
        api_url: "",
        api_key: "",
        models: [
          {
            id: "ag-1",
            model_id: "gemini",
            request: {
              extra_headers: { "X-Test": "1" },
              extra_headers_custom_enable: true,
              extra_body: { a: 1 },
              extra_body_custom_enable: true,
            },
            threshold: {
              input_token_limit: 1024,
              output_token_limit: 2048,
              concurrency_limit: 8,
              rpm_limit: 60,
            },
            generation: {
              temperature: 0.3,
              temperature_custom_enable: true,
              top_p: 0.7,
              top_p_custom_enable: true,
            },
          },
        ],
      },
      {
        ...TEST_RULE,
        provider_id: "antigravity",
        auth: "agyacp",
        protocol: "antigravity-acp",
        urls: { "antigravity-acp": "no_url_required" },
      },
      next_id,
    );
    expect(acp).toMatchObject({ api_url: "no_url_required", api_key: "no_key_required" });
    expect(acp.models[0]).toMatchObject({
      request: {
        extra_headers: {},
        extra_headers_custom_enable: false,
        extra_body: {},
        extra_body_custom_enable: false,
      },
      threshold: {
        input_token_limit: 1024,
        output_token_limit: 0,
        concurrency_limit: 0,
        rpm_limit: 0,
      },
      generation: { temperature_custom_enable: false, top_p_custom_enable: false },
    });
  });
});
