import { describe, expect, it } from "vitest";

import { Model, type ModelProtocol } from "../../domain/model";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import {
  adjust_model_thinking_level,
  resolve_model_capability,
  resolve_pi_thinking_level,
} from "./model-capability";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";

describe("统一模型能力", () => {
  it("Vertex 优先使用对应模板，项目资源只用模型身份匹配规格", () => {
    const vertex = {
      ...create_catalog_model("fixture-model"),
      api: "google-vertex",
      provider: "google-vertex",
      baseUrl: "https://aiplatform.googleapis.com/v1",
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
      resolve_model_capability(model, create_pi_model_index([developer, vertex, misleading])),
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
      ),
    ).toMatchObject({ reasoning: false });
    expect(resolve_model_capability(model, create_pi_model_index([developer]))).toMatchObject({
      reasoning: false,
      context_window: developer.contextWindow,
    });
  });
  it("容量聚合后应用产品输出上限，思考能力独立按协议解析", () => {
    const catalog = create_pi_model_index([
      {
        ...create_catalog_model("small-model"),
        contextWindow: 128_000,
        maxTokens: 8_000,
      },
      { ...create_catalog_model("catalog-model"), contextWindow: 128_000, maxTokens: 16_000 },
      { ...create_catalog_model("catalog-model"), contextWindow: 600_000, maxTokens: 8_000 },
      { ...create_catalog_model("small-window"), contextWindow: 128_000, maxTokens: 96_000 },
      { ...create_catalog_model("large-window"), contextWindow: 1_000_000, maxTokens: 256_000 },
    ]);
    expect(
      resolve_model_capability(
        create_model("openai-responses", "vendor/catalog-model:fast"),
        catalog,
      ),
    ).toMatchObject({
      context_window: 600_000,
      max_tokens: 16_000,
      agent_limits: { context_window: 600_000, max_output_tokens: 16_000 },
    });
    expect(
      resolve_model_capability(create_model("openai-responses", "small-model"), catalog),
    ).toMatchObject({
      context_window: 128_000,
      max_tokens: 8_000,
      agent_limits: { context_window: 128_000, max_output_tokens: 8_000 },
    });
    expect(
      resolve_model_capability(create_model("anthropic-messages", "small-model"), catalog),
    ).toMatchObject({
      context_window: 128_000,
      max_tokens: 8_000,
      reasoning: false,
      available_thinking_levels: ["DEFAULT"],
    });
    const small = resolve_model_capability(
      create_model("openai-responses", "small-window"),
      catalog,
    );
    const large = resolve_model_capability(
      create_model("openai-responses", "large-window"),
      catalog,
    );
    expect(large.agent_limits.max_output_tokens).toBeGreaterThan(
      small.agent_limits.max_output_tokens,
    );
    expect(small.agent_limits.max_output_tokens).toBeLessThanOrEqual(small.max_tokens!);
    expect(large.agent_limits.max_output_tokens).toBeLessThanOrEqual(large.max_tokens!);
  });

  it.each(["openai-completions", "openai-responses"] as const)(
    "%s 豆包提供思考等级并按协议解析请求策略",
    (protocol) => {
      const capability = resolve_model_capability(
        { ...create_model(protocol, "doubao-seed-evolving"), provider: "volcengine" },
        create_pi_model_index([]),
      );

      expect(capability.available_thinking_levels).toEqual([
        "DEFAULT",
        "OFF",
        "LOW",
        "MEDIUM",
        "HIGH",
      ]);
      expect(capability.request).toEqual(
        protocol === "openai-responses"
          ? { responses_audio_format: "audio_url", supports_reasoning_summary: false }
          : undefined,
      );
    },
  );

  it.each(["openai-completions", "openai-responses"] as const)(
    "%s DeepSeek V4.1 Flash 在目录缺失或等级受限时提供官方思考等级",
    (protocol) => {
      const restricted: PiCatalogModel = {
        ...create_catalog_model("deepseek-v4.1-flash"),
        api: "openai-completions",
        reasoning: false,
        thinkingLevelMap: { off: null, low: null, medium: "medium", xhigh: "xhigh", max: null },
        compat: { supportsReasoningEffort: false },
      };
      for (const catalog of [[], [restricted]]) {
        const capability = resolve_model_capability(
          create_model(protocol, "deepseek-v4.1-flash"),
          create_pi_model_index(catalog),
        );

        expect(capability.available_thinking_levels).toEqual([
          "DEFAULT",
          "OFF",
          "LOW",
          "HIGH",
          "MAX",
        ]);
      }
    },
  );

  it("用户非零容量覆盖自动值并保留压缩预留", () => {
    const context_window = 100_000;
    const requested_max_output_tokens = 90_000;
    const model = create_model("openai-completions", "deepseek-flash", {
      context_window,
      max_output_tokens: requested_max_output_tokens,
    });

    expect(resolve_model_capability(model, create_pi_model_index([]))).toMatchObject({
      agent_config: { context_window },
      agent_limits: {
        context_window,
        max_output_tokens: context_window - AGENT_COMPACTION_RESERVE_TOKENS,
      },
    });
  });

  it("开关型思考按当前协议投影等级和历史要求", () => {
    const catalog = create_pi_model_index([
      {
        ...create_catalog_model("toggle-model"),
        api: "openai-completions",
        compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true },
      },
    ]);
    const completions = resolve_model_capability(
      create_model("openai-completions", "toggle-model"),
      catalog,
    );
    expect(completions.available_thinking_levels).toEqual(["DEFAULT", "OFF", "LOW"]);
    expect(completions.compat).toMatchObject({
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
    });
    expect(
      resolve_model_capability(create_model("openai-responses", "toggle-model"), catalog)
        .available_thinking_levels,
    ).toEqual(["DEFAULT", "OFF", "LOW", "MEDIUM", "HIGH"]);
  });

  it.each(["openai-responses", "sakura"] as const)(
    "%s 能力缺失时提供保持默认和安全容量",
    (format) => {
      const capability = resolve_capability(format, "unknown-model");

      expect(capability.available_thinking_levels).toEqual(["DEFAULT"]);
      expect(capability.agent_limits.context_window).toBeGreaterThan(0);
      expect(capability.agent_limits.max_output_tokens).toBeGreaterThan(0);
      expect(capability.agent_limits.max_output_tokens).toBeLessThan(
        capability.agent_limits.context_window,
      );
      expect(resolve_pi_thinking_level("HIGH", capability.available_thinking_levels)).toBe("off");
    },
  );

  it("模型配置归一化时把失效等级调整为更低或最低可用等级", () => {
    expect(adjust_model_thinking_level("MEDIUM", ["DEFAULT", "LOW", "MEDIUM", "HIGH"])).toBe(
      "MEDIUM",
    );
    expect(adjust_model_thinking_level("MEDIUM", ["DEFAULT", "OFF", "LOW", "HIGH"])).toBe("LOW");
    expect(adjust_model_thinking_level("MEDIUM", ["DEFAULT"])).toBe("DEFAULT");
    expect(adjust_model_thinking_level("MAX", ["OFF", "LOW", "HIGH"])).toBe("HIGH");
    expect(adjust_model_thinking_level("LOW", ["HIGH", "MAX"])).toBe("HIGH");
  });

  it("地址、协议与模型共同授权端点扩展，名称回退只保留模型适配", () => {
    const model_compat = {
      thinkingFormat: "openrouter",
      requiresNonNullAssistantContent: true,
      supportsStrictMode: false,
    } as const;
    const router: PiCatalogModel = {
      ...create_catalog_model("shared-model"),
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "https://router.example/v1",
      compat: {
        ...model_compat,
        supportsMidConvoSystemMessages: true,
        promptCacheKeyMode: "enabled",
        sendSessionAffinityHeaders: true,
        requiresToolsWithToolHistory: true,
      },
    };
    const hosted: PiCatalogModel = {
      ...router,
      provider: "nvidia",
      baseUrl: "https://hosted.example/v1",
      compat: { supportsReasoningEffort: false },
    };
    const model = Model.from_json(
      {
        protocol: "openai-completions",
        model_id: "shared-model",
        api_url: "https://HOSTED.example:443/v1/chat/completions/",
      },
      "test",
    );
    expect(resolve_model_capability(model, create_pi_model_index([router, hosted])).compat).toEqual(
      hosted.compat,
    );
    const relay = Model.from_json(
      { ...model.to_json(), api_url: "https://relay.example/v1" },
      "test",
    );
    expect(resolve_model_capability(relay, create_pi_model_index([hosted, router])).compat).toEqual(
      model_compat,
    );
    const other_path = Model.from_json(
      { ...model.to_json(), api_url: "https://hosted.example/other/v1" },
      "test",
    );
    expect(
      resolve_model_capability(other_path, create_pi_model_index([hosted, router])).compat,
    ).toEqual(model_compat);
    expect(
      resolve_model_capability(
        model,
        create_pi_model_index([router, { ...hosted, api: "openai-responses" }]),
      ).compat,
    ).toEqual(model_compat);
  });

  it("目录乱序或新增托管平台同名记录不改变可信模板，原厂同协议记录优先", () => {
    const aggregated: PiCatalogModel = {
      ...create_catalog_model("shared-model"),
      provider: "openrouter",
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        max: "max",
      },
    };
    const hosted: PiCatalogModel = {
      ...create_catalog_model("shared-model"),
      provider: "nvidia",
      reasoning: false,
    };
    const native: PiCatalogModel = {
      ...create_catalog_model("shared-model"),
      provider: "openai",
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
    };
    for (const catalog of [[aggregated], [hosted, aggregated], [aggregated, hosted]]) {
      expect(
        resolve_model_capability(
          create_model("openai-responses", "shared-model"),
          create_pi_model_index(catalog),
        ).available_thinking_levels,
      ).toEqual(["DEFAULT", "LOW", "HIGH", "MAX"]);
    }
    const catalog: PiCatalogModel[] = [hosted, aggregated, native];
    expect(
      resolve_model_capability(
        create_model("openai-responses", "shared-model"),
        create_pi_model_index(catalog),
      ).available_thinking_levels,
    ).toEqual(["DEFAULT", "HIGH"]);
  });

  it("同协议优先于跨协议原厂，未知来源冲突不依赖目录顺序猜测", () => {
    const exact: PiCatalogModel = {
      ...create_catalog_model("shared-model"),
      provider: "openrouter",
      api: "openai-completions",
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
    };
    const catalog: PiCatalogModel[] = [create_catalog_model("shared-model"), exact];
    expect(
      resolve_model_capability(
        create_model("openai-completions", "shared-model"),
        create_pi_model_index(catalog),
      ).available_thinking_levels,
    ).toEqual(["DEFAULT", "HIGH"]);
    const first = { ...exact, provider: "unknown-one" };
    const second = { ...exact, provider: "unknown-two", reasoning: false };
    for (const catalog of [
      [first, second],
      [second, first],
    ]) {
      expect(
        resolve_model_capability(
          create_model("openai-completions", "shared-model"),
          create_pi_model_index(catalog),
        ).available_thinking_levels,
      ).toEqual(["DEFAULT"]);
    }
  });

  it("局部模型修正保留同协议目录字段，跨协议仅沿用等级", () => {
    const catalog = create_pi_model_index([
      {
        ...create_catalog_model("grok-4.6"),
        provider: "xai",
        api: "openai-completions",
        compat: {
          supportsStore: false,
          requiresReasoningContentOnAssistantMessages: true,
          supportsReasoningEffort: false,
        },
        thinkingLevelMap: { off: null, low: "low", max: "max" },
      },
    ]);
    expect(
      resolve_model_capability(create_model("openai-completions", "grok-4.6"), catalog).compat,
    ).toMatchObject({
      supportsStore: false,
      requiresReasoningContentOnAssistantMessages: true,
      supportsReasoningEffort: true,
      thinkingFormat: "openai",
    });
    const responses = resolve_model_capability(
      create_model("openai-responses", "grok-4.6"),
      catalog,
    );
    expect(responses.compat).toBeUndefined();
    expect(responses.thinking_level_map).toMatchObject({ off: null, max: "max" });
  });

  it("官方 Mistral Responses 按同部署借用原生 Chat 思考档位并剥离协议兼容字段", () => {
    const mistral_chat: PiCatalogModel = {
      ...create_catalog_model("mistral-fixture"),
      api: "mistral-conversations",
      provider: "mistral",
      baseUrl: "https://api.mistral.ai",
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
      compat: { supportsMidConvoSystemMessages: true },
    };
    const third_party: PiCatalogModel = {
      ...create_catalog_model("mistral-fixture"),
      api: "openai-completions",
      provider: "opencode",
      baseUrl: "https://opencode.example/v1",
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
    };
    const official_model = Model.from_json(
      {
        protocol: "openai-responses",
        provider: "mistral",
        api_url: "https://api.mistral.ai/v1",
        model_id: "mistral-fixture",
      },
      "official",
    );
    const borrowed = resolve_model_capability(
      official_model,
      create_pi_model_index([third_party, mistral_chat]),
    );
    expect(borrowed.available_thinking_levels).toEqual(["DEFAULT", "LOW", "MEDIUM", "HIGH"]);
    expect(borrowed.compat).toBeUndefined();

    // 同部署存在原生 Responses 记录时不再跨协议借用。
    const native_responses: PiCatalogModel = {
      ...mistral_chat,
      api: "openai-responses",
      thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high" },
    };
    expect(
      resolve_model_capability(
        official_model,
        create_pi_model_index([mistral_chat, native_responses]),
      ).available_thinking_levels,
    ).toEqual(["DEFAULT", "OFF", "HIGH"]);

    // 非官方中转不会跨协议借用 mistral-conversations。
    const relay_model = Model.from_json(
      {
        protocol: "openai-responses",
        api_url: "https://relay.example/v1",
        model_id: "mistral-fixture",
      },
      "relay",
    );
    expect(
      resolve_model_capability(relay_model, create_pi_model_index([mistral_chat]))
        .available_thinking_levels,
    ).toEqual(["DEFAULT"]);
  });
});

/** 以默认用户配置观察公开能力结果。 */
function resolve_capability(protocol: ModelProtocol, model_id: string) {
  return resolve_model_capability(create_model(protocol, model_id), create_pi_model_index([]));
}

/** 构造能力解析输入，自动容量与显式容量使用同一归一入口。 */
function create_model(
  protocol: ModelProtocol,
  model_id: string,
  agent = { context_window: 0, max_output_tokens: 0 },
): Model {
  return Model.from_json(
    {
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
    baseUrl: "https://api.openai.com/v1",
    provider: "openai",
    reasoning: true,
    contextWindow: 0,
    maxTokens: 0,
  };
}
