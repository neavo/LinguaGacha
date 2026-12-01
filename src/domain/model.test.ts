import { describe, expect, it } from "vitest";

import { AGENT_COMPACTION_RESERVE_TOKENS, DEFAULT_MODEL_AGENT_CONFIG } from "./model-agent";
import { DEFAULT_MODEL_THRESHOLD_CONFIG, Model, normalize_model_selection } from "./model";

describe("Model", () => {
  it("速度配置补齐默认值，并通过序列化保留选择", () => {
    expect(
      Model.from_json({ protocol: "openai-responses", request: { speed_level: "invalid" } }, "test")
        .request.speed_level,
    ).toBe("DEFAULT");
    const model = Model.from_json(
      { protocol: "openai-responses", request: { speed_level: "ULTRAFAST" } },
      "test",
    );
    expect(Model.from_json(model.to_json(), "copy").request.speed_level).toBe("ULTRAFAST");
  });
  it("从不完整及旧设置生成稳定的模型快照", () => {
    const model = Model.from_json(
      {
        name: "demo-model",
        type: "unknown",
        protocol: "unknown",
        request: {
          extra_headers: { "X-Trace": "1" },
          extra_headers_custom_enable: 1,
        },
        threshold: {
          output_token_limit: "invalid",
          concurrency_limit: "2",
        },
        thinking: { level: "unknown" },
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

    const snapshot = model.to_json();
    expect(snapshot).toMatchObject({
      id: "generated-id",
      provider: "custom",
      protocol: "openai-completions",
      request: { extra_headers: { "X-Trace": "1" }, extra_headers_custom_enable: true },
      threshold: {
        output_token_limit: DEFAULT_MODEL_THRESHOLD_CONFIG.output_token_limit,
        concurrency_limit: 2,
      },
      generation: { temperature: 0.1, top_p_custom_enable: true },
    });
    expect(snapshot.generation).not.toHaveProperty("presence_penalty");
  });

  it("Agent 容量合法时完整往返，超限时调小输出，损坏时整组恢复默认", () => {
    const available_output_tokens = 10_000;
    const adjusted_context_window = AGENT_COMPACTION_RESERVE_TOKENS + available_output_tokens;
    const model = Model.from_json(
      {
        agent: { context_window: 400_000, max_output_tokens: 50_000 },
      },
      "valid-agent",
    );
    const serialized_agent = model.to_json()["agent"];
    expect(serialized_agent).toEqual({ context_window: 400_000, max_output_tokens: 50_000 });
    serialized_agent["context_window"] = 1;
    expect(model.to_json()["agent"]).toEqual({
      context_window: 400_000,
      max_output_tokens: 50_000,
    });
    expect(
      Model.from_json(
        {
          agent: {
            context_window: adjusted_context_window,
            max_output_tokens: adjusted_context_window,
          },
        },
        "adjusted-agent",
      ).to_json()["agent"],
    ).toEqual({
      context_window: adjusted_context_window,
      max_output_tokens: available_output_tokens,
    });
    expect(
      Model.from_json(
        {
          agent: { context_window: AGENT_COMPACTION_RESERVE_TOKENS, max_output_tokens: 1 },
        },
        "dirty-agent",
      ).to_json()["agent"],
    ).toEqual(DEFAULT_MODEL_AGENT_CONFIG);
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
