import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL_THRESHOLD_CONFIG,
  normalize_model_config,
  normalize_model_selection,
} from "./model";

describe("模型配置", () => {
  it("速度配置接受有效档位，未知值回退到默认档位", () => {
    expect(
      normalize_model_config(
        { protocol: "openai-responses", request: { speed_level: "invalid" } },
        "test",
      ).request.speed_level,
    ).toBe("DEFAULT");
    const model = normalize_model_config(
      { protocol: "openai-responses", request: { speed_level: "ULTRAFAST" } },
      "test",
    );
    expect(model.request.speed_level).toBe("ULTRAFAST");
  });
  it("从不完整及旧设置生成稳定的模型快照", () => {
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
          presence_penalty_custom_enable: true,
          frequency_penalty: 0.5,
          frequency_penalty_custom_enable: true,
        },
      },
      "generated-id",
    );

    expect(model).toMatchObject({
      id: "generated-id",
      request: { extra_headers: { "X-Trace": "1" }, extra_headers_custom_enable: true },
      threshold: {
        output_token_limit: DEFAULT_MODEL_THRESHOLD_CONFIG.output_token_limit,
        concurrency_limit: 2,
      },
      generation: { temperature: 0.1, top_p_custom_enable: true },
      agent: { context_window: 288_000, max_output_tokens: 32_000 },
    });
    expect(model.request).not.toHaveProperty("unknown");
    expect(model.generation).not.toHaveProperty("presence_penalty");
  });

  it("模型选择规范化，缺失的功能用途默认跟随主控", () => {
    expect(
      normalize_model_selection({
        translation: " translation-model ",
        agent: "agent-model",
        unknown: "ignored",
      }),
    ).toEqual({
      translation: "translation-model",
      agent: "agent-model",
      agent_batch_translation: null,
      agent_media: null,
    });
  });
});
