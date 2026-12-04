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
      threshold: { concurrency_limit: 2 },
      thinking: { level: "OFF" },
      generation: { temperature: 0.1, top_p_custom_enable: true },
      agent: { context_window: 288_000, max_output_tokens: 32_000 },
    });
    expect(model.threshold.output_token_limit).toBeGreaterThan(0);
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
