import { providers } from "../../test/model-provider-fixture";
import { describe, expect, it } from "vitest";

import { find_runtime_model_by_id, resolve_model_for_usage } from "./model-config-resolver";

describe("model-config-resolver", () => {
  const sample_providers = [
    {
      id: "prov-1",
      provider: "openai",
      name: "OpenAI",
      protocol: "openai-responses",
      api_url: "https://api.openai.com/v1",
      api_key: "sk-1",
      models: [
        {
          id: "model-1",
          model_id: "gpt-4.1",
          request: { extra_headers: { "X-Org": "org-1" }, extra_headers_custom_enable: true },
        },
        { id: "model-2", model_id: "gpt-4.1-mini" },
      ],
    },
    {
      id: "prov-2",
      provider: "deepseek",
      name: "DeepSeek",
      protocol: "openai-completions",
      api_url: "https://api.deepseek.com",
      api_key: "sk-2",
      models: [{ id: "model-3", model_id: "deepseek-chat" }],
    },
  ];

  it("执行用途分别解析命中的模型并合并供应商连接参数，可跟随用途未指定时跟随主控模型", () => {
    const config = {
      model_selection: {
        agent: "model-3",
        agent_batch_translation: "model-1",
        agent_media: null,
      },
      providers: sample_providers,
    };

    const translation = resolve_model_for_usage(config, "agent_batch_translation", providers);
    expect(translation).toMatchObject({
      id: "model-1",
      provider_id: "prov-1",
      provider: "openai",
      auth: "key",
      provider_name: "OpenAI",
      name: "gpt-4.1",
      model_id: "gpt-4.1",
      api_key: "sk-1",
      request: {
        extra_headers: { "X-Org": "org-1" },
        extra_headers_custom_enable: true,
      },
    });
    expect(resolve_model_for_usage(config, "agent", providers)?.id).toBe("model-3");
    expect(resolve_model_for_usage(config, "agent_media", providers)?.id).toBe("model-3");
    expect(find_runtime_model_by_id(config, "model-2", providers)?.model_id).toBe("gpt-4.1-mini");
  });

  it("可跟随用途失效时回退主控模型，主控失效时回退到首个可用模型", () => {
    const config = {
      model_selection: { agent: "model-2", agent_batch_translation: "missing" },
      providers: sample_providers,
    };

    expect(resolve_model_for_usage(config, "agent_batch_translation", providers)).toMatchObject({
      id: "model-2",
    });
    expect(
      resolve_model_for_usage(
        { model_selection: { agent: "missing" }, providers: sample_providers },
        "agent",
        providers,
      )?.id,
    ).toBe("model-1");
  });

  it("跳过坏供应商项与空模型供应商，在空白或未命中时返回空结果", () => {
    expect(
      resolve_model_for_usage(
        {
          providers: [
            null,
            "bad",
            { id: "empty-prov", provider: "openai", models: [] },
            sample_providers[1]!,
          ],
        },
        "agent",
        providers,
      )?.id,
    ).toBe("model-3");
    expect(
      resolve_model_for_usage({ providers: [] }, "agent_batch_translation", providers),
    ).toBeNull();
    expect(find_runtime_model_by_id({ providers: sample_providers }, " ", providers)).toBeNull();
    expect(
      find_runtime_model_by_id({ providers: sample_providers }, "missing", providers),
    ).toBeNull();
  });

  it("Antigravity 正常按 ID 与用途解析，主控悬空时优先回退用户供应商首项", () => {
    const mixed_providers = [
      {
        id: "antigravity",
        provider: "antigravity",
        name: "Antigravity",
        protocol: "antigravity-acp",
        api_url: "no_url_required",
        api_key: "no_key_required",
        models: [{ id: "ag-1", model_id: "gemini-4-hydrogen" }],
      },
      {
        id: "sakura",
        provider: "sakura",
        name: "Sakura",
        protocol: "openai-completions",
        api_url: "http://localhost:8080/v1",
        api_key: "no_key_required",
        models: [{ id: "sakura-1", model_id: "sakura-14b" }],
      },
      ...sample_providers,
    ];
    const active_config = {
      model_selection: { agent: "ag-1", agent_batch_translation: "ag-1" },
      providers: mixed_providers,
    };

    expect(find_runtime_model_by_id(active_config, "ag-1", providers)?.id).toBe("ag-1");
    expect(resolve_model_for_usage(active_config, "agent", providers)?.id).toBe("ag-1");

    const stale_config = {
      model_selection: { agent: "missing-id", agent_batch_translation: null },
      providers: mixed_providers,
    };
    expect(resolve_model_for_usage(stale_config, "agent", providers)?.id).toBe("model-1");
    expect(resolve_model_for_usage(stale_config, "agent_batch_translation", providers)?.id).toBe(
      "model-1",
    );
  });
});
