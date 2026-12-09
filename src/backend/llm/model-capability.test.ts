import { providers } from "../../test/model-provider-fixture";
import { describe, expect, it } from "vitest";

import { normalize_model_config, type ModelConfig, type ModelProtocol } from "../../domain/model";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import {
  adjust_model_thinking_level,
  resolve_model_capability,
  resolve_pi_thinking_level,
} from "./model-capability";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";

describe("统一模型能力", () => {
  it("Vertex 项目资源按模型短名与目录供应商判断思考能力", () => {
    const vertex = {
      ...create_catalog_model("fixture-model"),
      api: "google-vertex",
      provider: "google-vertex",
      reasoning: true,
      contextWindow: 128_000,
      maxTokens: 8_000,
    };
    const developer = {
      ...vertex,
      api: "google-generative-ai",
      provider: "google",
      reasoning: false,
    };
    const misleading = { ...vertex, id: "longer-project-model", contextWindow: 900_000 };
    const model = {
      ...create_model(
        "google-generative-ai",
        "projects/longer-project-model/locations/global/publishers/google/models/fixture-model",
      ),
      provider: "google-vertex" as const,
      protocol: "google-vertex" as const,
      api_url: "https://aiplatform.googleapis.com/v1",
    };
    expect(
      resolve_model_capability(
        model,
        create_pi_model_index([developer, vertex, misleading]),
        providers,
      ),
    ).toMatchObject({
      reasoning: true,
      context_window: vertex.contextWindow,
    });
    expect(
      resolve_model_capability(
        {
          ...model,
          provider: "google",
          protocol: "google-generative-ai",
          api_url: "https://generativelanguage.googleapis.com",
          model_id: "fixture-model",
        },
        create_pi_model_index([vertex, developer]),
        providers,
      ),
    ).toMatchObject({ reasoning: false });
    expect(
      resolve_model_capability(model, create_pi_model_index([developer]), providers),
    ).toMatchObject({
      reasoning: false,
      context_window: developer.contextWindow,
    });
  });
  it("容量跨全量命中取最大，跨供应商单条命中继承思考能力但不借用 compat", () => {
    const catalog = create_pi_model_index([
      {
        ...create_catalog_model("small-model"),
        contextWindow: 128_000,
        maxTokens: 8_000,
        compat: { thinkingFormat: "deepseek" },
      },
      { ...create_catalog_model("catalog-model"), contextWindow: 128_000, maxTokens: 16_000 },
      {
        ...create_catalog_model("vendor/catalog-model"),
        provider: "openrouter",
        contextWindow: 600_000,
        maxTokens: 8_000,
      },
      { ...create_catalog_model("small-window"), contextWindow: 128_000, maxTokens: 96_000 },
      { ...create_catalog_model("large-window"), contextWindow: 1_000_000, maxTokens: 256_000 },
    ]);
    expect(
      resolve_model_capability(
        create_model("openai-responses", "vendor/catalog-model:fast"),
        catalog,
        providers,
      ),
    ).toMatchObject({
      context_window: 600_000,
      max_tokens: 16_000,
      agent_limits: { context_window: 600_000, max_output_tokens: 16_000 },
    });
    expect(
      resolve_model_capability(create_model("openai-responses", "small-model"), catalog, providers),
    ).toMatchObject({
      context_window: 128_000,
      max_tokens: 8_000,
      agent_limits: { context_window: 128_000, max_output_tokens: 8_000 },
    });
    const cross_provider = resolve_model_capability(
      create_model("openai-completions", "small-model"),
      catalog,
      providers,
    );
    expect(cross_provider).toMatchObject({
      context_window: 128_000,
      max_tokens: 8_000,
      reasoning: true,
      available_thinking_levels: ["DEFAULT", "OFF", "LOW", "MEDIUM", "HIGH"],
    });
    expect(cross_provider.compat).toBeUndefined();
    const small = resolve_model_capability(
      create_model("openai-responses", "small-window"),
      catalog,
      providers,
    );
    const large = resolve_model_capability(
      create_model("openai-responses", "large-window"),
      catalog,
      providers,
    );
    expect(large.agent_limits.max_output_tokens).toBeGreaterThan(
      small.agent_limits.max_output_tokens,
    );
    expect(small.agent_limits.max_output_tokens).toBeLessThanOrEqual(small.max_tokens!);
    expect(large.agent_limits.max_output_tokens).toBeLessThanOrEqual(large.max_tokens!);
  });

  it("用户非零容量覆盖自动值并保留压缩预留", () => {
    const context_window = 100_000;
    const requested_max_output_tokens = 90_000;
    const model = create_model("openai-completions", "deepseek-flash", {
      context_window,
      max_output_tokens: requested_max_output_tokens,
    });

    expect(resolve_model_capability(model, create_pi_model_index([]), providers)).toMatchObject({
      agent_config: { context_window },
      agent_limits: {
        context_window,
        max_output_tokens: context_window - AGENT_COMPACTION_RESERVE_TOKENS,
      },
    });
  });

  it("专用翻译模型跳过同名云端能力且不暴露手动思考档位，Index-Translate 仅官方域名附带 UA", () => {
    const entry = { ...create_catalog_model("fixture-model"), contextWindow: 128_000 };
    const sakura = resolve_model_capability(
      { ...create_model("openai-completions", entry.id), provider: "sakura" },
      create_pi_model_index([entry]),
      providers,
    );
    expect(sakura.reasoning).toBe(false);
    expect(sakura.available_thinking_levels).toEqual(["DEFAULT"]);
    expect(sakura.agent_limits.max_output_tokens).toBeLessThan(sakura.agent_limits.context_window);
    expect(resolve_pi_thinking_level("HIGH", sakura.available_thinking_levels)).toBe("off");

    const local_index = resolve_model_capability(
      {
        ...create_model("openai-completions", entry.id),
        provider: "index-translate",
        api_url: "http://127.0.0.1:8000/v1",
      },
      create_pi_model_index([entry]),
      providers,
    );
    expect(local_index.available_thinking_levels).toEqual(["DEFAULT"]);
    expect(local_index.request).toEqual({
      default_body: { chat_template_kwargs: { enable_thinking: false } },
    });

    const official_index = resolve_model_capability(
      {
        ...create_model("openai-completions", entry.id),
        provider: "index-translate",
        api_url: "https://index-translate.bilibili.com/v1",
      },
      create_pi_model_index([entry]),
      providers,
    );
    expect(official_index.request).toEqual({
      user_agent: "Index-Translate-Client/1.0",
      default_body: { chat_template_kwargs: { enable_thinking: false } },
    });
  });

  it.each([
    { window: undefined, context_window: 500_000, max_output_tokens: 64_000 },
    { window: 1_048_576, context_window: 500_000, max_output_tokens: 64_000 },
    { window: 200_000, context_window: 200_000, max_output_tokens: 32_000 },
  ])("托管 ACP 窗口 $window，忽略旧的手动 Agent 容量", (limits) => {
    const { window, ...agent_limits } = limits;
    const model = {
      ...create_model("antigravity-acp", "fixture-model", {
        context_window: 900_000,
        max_output_tokens: 100_000,
      }),
      provider: "antigravity",
    };
    const capability = resolve_model_capability(model, create_pi_model_index([]), providers, {
      get_cached_model_capability: () => (window === undefined ? undefined : { window }),
    });
    expect(capability).toMatchObject({
      agent_config: { context_window: 0, max_output_tokens: 0 },
      agent_limits,
    });
  });

  it("按供应商、协议和型号叠加本地规则，不依赖接口地址", () => {
    const rule = providers.resolve("custom");
    const reader = {
      resolve: () => rule,
      overrides: [
        {
          match: { provider: "custom" },
          reasoning: true,
          context_window: 120_000,
          thinking_level_map: { low: "low", high: "high" },
          request: { responses_audio_format: "audio_url" },
        },
        {
          match: { protocol: "openai-responses", model: "alias.*-flash" },
          context_window: 160_000,
          max_tokens: 12_000,
          thinking_level_map: { low: null },
          request: { supports_reasoning_summary: false },
        },
        { match: { model: "alias.*" }, compat: { thinkingFormat: "deepseek" } },
        { match: { model: "aliasx*" }, reasoning: false },
      ],
    } as const;
    const model = {
      ...create_model("openai-responses", "Alias.V1-FLASH"),
      api_url: "https://proxy.test/v1/responses/",
    };
    const index = create_pi_model_index([]);
    const result = resolve_model_capability(model, index, reader);
    expect(result).toMatchObject({
      context_window: 160_000,
      max_tokens: 12_000,
      agent_limits: { context_window: 160_000, max_output_tokens: 12_000 },
      available_thinking_levels: ["DEFAULT", "OFF", "MEDIUM", "HIGH"],
      thinking_level_map: { low: null, high: "high" },
      request: { responses_audio_format: "audio_url", supports_reasoning_summary: false },
    });
    expect(result.compat).toBeUndefined();
    expect(
      resolve_model_capability({ ...model, protocol: "openai-completions" }, index, reader).compat,
    ).toEqual({ thinkingFormat: "deepseek" });
    expect(
      resolve_model_capability({ ...model, api_url: "https://other.test/v2" }, index, reader)
        .context_window,
    ).toBe(160_000);
  });
  it("模型配置归一化时把失效等级调整为更低或最低可用等级", () => {
    expect(adjust_model_thinking_level("MEDIUM", ["DEFAULT", "LOW", "MEDIUM", "HIGH"])).toBe(
      "MEDIUM",
    );
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT", "LOW", "MEDIUM"])).toBe("MEDIUM");
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT", "LOW", "MAX"])).toBe("LOW");
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT"])).toBe("DEFAULT");
    expect(adjust_model_thinking_level("MAX", ["OFF", "LOW", "HIGH"])).toBe("HIGH");
    expect(adjust_model_thinking_level("LOW", ["HIGH", "MAX"])).toBe("HIGH");
  });

  it("本供应商精确项优先，跨供应商按原厂优先与同级思考规则消歧，compat 仅取本供应商同协议项", () => {
    const first_party: PiCatalogModel = {
      ...create_catalog_model("Fixture"),
      provider: "openai",
      api: "openai-completions",
      contextWindow: 272_000,
      maxTokens: 64_000,
      thinkingLevelMap: { low: null, max: "max" },
      compat: { thinkingFormat: "deepseek" },
    };
    const third_party: PiCatalogModel = {
      ...create_catalog_model("vendor/Fixture"),
      provider: "openrouter",
      api: "openai-completions",
      contextWindow: 1_050_000,
      maxTokens: 128_000,
      thinkingLevelMap: {
        off: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
      compat: { thinkingFormat: "openrouter" },
    };
    const catalog = create_pi_model_index([third_party, first_party]);
    const own_levels = ["DEFAULT", "OFF", "MEDIUM", "HIGH", "MAX"];

    // 本供应商精确命中：思考与 compat 用本供应商，容量仍跨全量取最大。
    expect(
      resolve_model_capability(
        { ...create_model("openai-completions", "Fixture"), provider: "openai" as const },
        catalog,
        providers,
      ),
    ).toMatchObject({
      available_thinking_levels: own_levels,
      compat: first_party.compat,
      context_window: 1_050_000,
      max_tokens: 128_000,
    });
    // 本供应商不同协议：保留思考能力，不复用不同协议的 compat。
    const responses = resolve_model_capability(
      { ...create_model("openai-responses", "Fixture"), provider: "openai" as const },
      catalog,
      providers,
    );
    expect(responses.available_thinking_levels).toEqual(own_levels);
    expect(responses.compat).toBeUndefined();
    // 第三方供应商精确命中时使用自己的思考和 compat。
    expect(
      resolve_model_capability(
        {
          ...create_model("openai-completions", "vendor/Fixture"),
          provider: "openrouter" as const,
        },
        catalog,
        providers,
      ),
    ).toMatchObject({
      available_thinking_levels: ["DEFAULT", "LOW", "MEDIUM", "HIGH", "XHIGH", "MAX"],
      compat: third_party.compat,
    });
    // 跨供应商与别名命中：原厂优先于第三方（即使第三方档位更多），不借用 compat。
    for (const other of [
      { ...create_model("openai-completions", "fixture"), provider: "openai" as const },
      { ...create_model("openai-completions", "proxy/Fixture-fast"), provider: "custom" as const },
    ]) {
      const resolved = resolve_model_capability(other, catalog, providers);
      expect(resolved.available_thinking_levels).toEqual(own_levels);
      expect(resolved.context_window).toBe(1_050_000);
      expect(resolved.compat).toBeUndefined();
    }
  });

  it("同级多条命中时显式档位表优先于未配置，再取产品暴露档位多的记录", () => {
    const implicit_default: PiCatalogModel = {
      ...create_catalog_model("step-fixture"),
      provider: "opencode",
      api: "openai-completions",
    };
    const explicit_narrow: PiCatalogModel = {
      ...create_catalog_model("stepfun/step-fixture"),
      provider: "openrouter",
      api: "openai-completions",
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
    };
    const explicit_wider: PiCatalogModel = {
      ...create_catalog_model("step-fixture"),
      provider: "opencode-go",
      api: "openai-completions",
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
    };
    const target = create_model("openai-completions", "step-fixture");
    // 仅存在未配置档位表与显式 3 档时，显式档位表优先（避免默认 4 档反杀）。
    expect(
      resolve_model_capability(
        target,
        create_pi_model_index([implicit_default, explicit_narrow]),
        providers,
      ).available_thinking_levels,
    ).toEqual(["DEFAULT", "LOW", "MEDIUM", "HIGH"]);
    // 都有显式档位表时，取产品可见档位更多的记录。
    expect(
      resolve_model_capability(
        target,
        create_pi_model_index([implicit_default, explicit_narrow, explicit_wider]),
        providers,
      ).available_thinking_levels,
    ).toEqual(["DEFAULT", "LOW", "MEDIUM", "HIGH", "XHIGH"]);
  });
});

/** 构造能力解析输入，自动容量与显式容量使用同一归一入口。 */
function create_model(
  protocol: ModelProtocol,
  model_id: string,
  agent = { context_window: 0, max_output_tokens: 0 },
): ModelConfig {
  return normalize_model_config(
    {
      provider: "custom",
      protocol,
      model_id,
      agent,
    },
    "test-model",
  );
}

/** 提供独立于供应商目录更新的匹配样本。 */
function create_catalog_model(id: string): PiCatalogModel {
  return {
    id,
    api: "openai-responses",
    provider: "openai",
    reasoning: true,
    contextWindow: 0,
    maxTokens: 0,
  };
}
