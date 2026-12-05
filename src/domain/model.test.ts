import { describe, expect, it } from "vitest";

import { DEFAULT_SEARCH_PROVIDER_ID } from "./search";
import {
  normalize_model_config,
  normalize_model_selection,
  normalize_provider_config,
  type ProviderRule,
} from "./model";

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
  it("从不完整及旧设置生成稳定的模型快照并丢弃未知扩展键", () => {
    const model = normalize_model_config(
      {
        name: "demo-model",
        type: "unknown",
        request: {
          unknown: true,
          extra_headers: { "X-Trace": "1" },
          extra_headers_custom_enable: 1,
        },
        threshold: {
          output_token_limit: "invalid",
          concurrency_limit: "2",
        },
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
      request: { extra_headers: { "X-Trace": "1" }, extra_headers_custom_enable: true },
      threshold: { concurrency_limit: 2, output_token_limit: 0 },
      thinking: { level: "OFF" },
      generation: { temperature: 0.1, top_p_custom_enable: true },
      agent: { context_window: 288_000, max_output_tokens: 32_000 },
    });
    expect(model.request).not.toHaveProperty("unknown");
    expect(model.generation).not.toHaveProperty("presence_penalty");
  });

  it("供应商归一化维护同供应商 model_id 唯一且空列表补齐默认单模型", () => {
    let seq = 0;
    const next_id = () => `id-${++seq}`;
    const deduped = normalize_provider_config(
      {
        id: "prov-1",
        models: [
          { id: "m-1", model_id: "gpt-4.1" },
          { id: "m-2", model_id: "gpt-4.1" },
          { id: "m-3", model_id: "gpt-4.1-mini" },
        ],
      },
      TEST_RULE,
      next_id,
    );
    expect(deduped.models.map((item) => [item.id, item.model_id])).toEqual([
      ["m-1", "gpt-4.1"],
      ["m-3", "gpt-4.1-mini"],
    ]);

    const empty = normalize_provider_config({ models: [] }, TEST_RULE, next_id);
    expect(empty.id).toMatch(/^id-/u);
    expect(empty.models).toHaveLength(1);
    expect(empty.models[0]!.model_id).toBe("default-model");

    // 存量 ACP 持久化配置归一化时显式回显模板占位连接，并清零自定义头/体、手动限流、输出上限与采样开关。
    const acp = normalize_provider_config(
      {
        id: "antigravity",
        api_url: "",
        api_key: "",
        models: [
          {
            id: "ag-1",
            model_id: "gemini-4-hydrogen",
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
        api_key: "no_key_required",
      },
      next_id,
    );
    expect(acp).toMatchObject({
      api_url: "no_url_required",
      api_key: "no_key_required",
    });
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
      generation: {
        temperature_custom_enable: false,
        top_p_custom_enable: false,
      },
    });
  });

  it("模型选择规范化，缺失的功能用途默认跟随主控", () => {
    expect(
      normalize_model_selection({
        agent_media: " media-model ",
        agent: "agent-model",
        unknown: "ignored",
      }),
    ).toEqual({
      agent: "agent-model",
      agent_batch_translation: null,
      agent_search: DEFAULT_SEARCH_PROVIDER_ID,
      agent_media: "media-model",
    });
  });
});
