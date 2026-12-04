import type { ProviderEntrySnapshot, ProviderModelEntrySnapshot } from "@shared/model-page";

/** 为模型页测试提供完整的单模型条目快照。 */
export function create_model_entry_snapshot(
  overrides: Partial<ProviderModelEntrySnapshot> = {},
): ProviderModelEntrySnapshot {
  return {
    id: "model-1",
    model_id: "alpha-model",
    available_thinking_levels: ["OFF", "LOW", "MEDIUM", "HIGH", "XHIGH", "MAX"],
    agent: {
      context_window: 0,
      max_output_tokens: 0,
    },
    agent_limits: { context_window: 256_000, max_output_tokens: 32_000 },
    request: {
      speed_level: "DEFAULT",
      extra_body: { temperature: 1 },
      extra_body_custom_enable: false,
    },
    threshold: {
      input_token_limit: 0,
      output_token_limit: 0,
      rpm_limit: 0,
      concurrency_limit: 0,
    },
    thinking: { level: "OFF" },
    generation: {
      temperature: 1,
      temperature_custom_enable: false,
      top_p: 1,
      top_p_custom_enable: false,
    },
    ...overrides,
  };
}

/** 为模型页测试提供完整、可按顶层字段覆盖的两层供应商快照。 */
export function create_provider_snapshot(
  overrides: Partial<ProviderEntrySnapshot> = {},
): ProviderEntrySnapshot {
  const models = overrides.models ?? [create_model_entry_snapshot()];
  return {
    id: "provider-1",
    provider: "custom",
    group: "llm_user",
    auth: "api_key",
    name: "默认供应商",
    protocol: "openai-completions",
    api_url: "https://api.example.test",
    api_key: "secret",
    extra_headers: { Authorization: "Bearer token" },
    extra_headers_custom_enable: false,
    ...overrides,
    models,
  };
}
