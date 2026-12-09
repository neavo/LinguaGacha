import { describe, expect, it } from "vitest";

import { normalize_model_config, type ModelConfig, type ModelProtocol } from "../../domain/model";
import { AGENT_COMPACTION_RESERVE_TOKENS } from "../../domain/model-agent";
import { providers } from "../../test/model-provider-fixture";
import {
  adjust_model_thinking_level,
  resolve_model_capability,
  resolve_pi_thinking_level,
} from "./model-capability";
import { create_pi_model_index, type PiCatalogModel } from "./pi-model-index";

function create_model(
  protocol: ModelProtocol,
  model_id: string,
  agent = { context_window: 0, max_output_tokens: 0 },
): ModelConfig {
  return normalize_model_config({ provider: "custom", protocol, model_id, agent }, "test-model");
}

function create_entry(id: string, overrides: Partial<PiCatalogModel> = {}): PiCatalogModel {
  return {
    id,
    api: "openai-responses",
    provider: "openai",
    reasoning: true,
    contextWindow: 0,
    maxTokens: 0,
    ...overrides,
  };
}

describe("统一模型能力", () => {
  it("Vertex 短名与本供应商精确项优先，跨供应商原厂与显式档位表消歧，容量取最大且不借用 compat", () => {
    // 1. Vertex 项目资源按短名匹配，同目录按供应商区分思考能力
    const vertex = create_entry("fixture-model", {
      api: "google-vertex",
      provider: "google-vertex",
      contextWindow: 128_000,
      maxTokens: 8_000,
    });
    const developer = {
      ...vertex,
      api: "google-generative-ai",
      provider: "google",
      reasoning: false,
    };
    const misleading = { ...vertex, id: "longer-project-model", contextWindow: 900_000 };
    const vertex_model = {
      ...create_model(
        "google-vertex",
        "projects/longer-project-model/locations/global/publishers/google/models/fixture-model",
      ),
      provider: "google-vertex" as const,
      api_url: "https://aiplatform.googleapis.com/v1",
    };
    expect(
      resolve_model_capability(
        vertex_model,
        create_pi_model_index([developer, vertex, misleading]),
        providers,
      ),
    ).toMatchObject({ reasoning: true, context_window: 128_000 });
    expect(
      resolve_model_capability(vertex_model, create_pi_model_index([developer]), providers),
    ).toMatchObject({ reasoning: false, context_window: 128_000 });

    // 2. 本供应商精确项优先、跨供应商原厂优先，容量跨全量取最大，compat 仅取本供应商同协议
    const first_party = create_entry("Fixture", {
      provider: "openai",
      api: "openai-completions",
      contextWindow: 272_000,
      maxTokens: 64_000,
      thinkingLevelMap: { low: null, max: "max" },
      compat: { thinkingFormat: "deepseek" },
    });
    const third_party = create_entry("vendor/Fixture", {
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
    });
    const catalog = create_pi_model_index([third_party, first_party]);
    const own_levels = ["DEFAULT", "OFF", "MEDIUM", "HIGH", "MAX"];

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
    const diff_proto = resolve_model_capability(
      { ...create_model("openai-responses", "Fixture"), provider: "openai" as const },
      catalog,
      providers,
    );
    expect(diff_proto.available_thinking_levels).toEqual(own_levels);
    expect(diff_proto.compat).toBeUndefined();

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

    const cross = resolve_model_capability(
      { ...create_model("openai-completions", "proxy/Fixture-fast"), provider: "custom" as const },
      catalog,
      providers,
    );
    expect(cross.available_thinking_levels).toEqual(own_levels);
    expect(cross.context_window).toBe(1_050_000);
    expect(cross.compat).toBeUndefined();

    // 3. 同级多条命中：显式档位表优先于未配置，再取档位更多记录
    const implicit = create_entry("step-fixture", {
      provider: "opencode",
      api: "openai-completions",
    });
    const narrow = create_entry("stepfun/step-fixture", {
      provider: "openrouter",
      api: "openai-completions",
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
    });
    const wider = create_entry("step-fixture", {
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
    });
    const target = create_model("openai-completions", "step-fixture");
    expect(
      resolve_model_capability(target, create_pi_model_index([implicit, narrow]), providers)
        .available_thinking_levels,
    ).toEqual(["DEFAULT", "LOW", "MEDIUM", "HIGH"]);
    expect(
      resolve_model_capability(target, create_pi_model_index([implicit, narrow, wider]), providers)
        .available_thinking_levels,
    ).toEqual(["DEFAULT", "LOW", "MEDIUM", "HIGH", "XHIGH"]);
  });

  it("手动容量保留压缩预留，ACP 托管窗口忽略手动值，思考等级失效按规则降级", () => {
    const manual = resolve_model_capability(
      create_model("openai-completions", "deepseek-flash", {
        context_window: 100_000,
        max_output_tokens: 90_000,
      }),
      create_pi_model_index([]),
      providers,
    );
    expect(manual).toMatchObject({
      agent_config: { context_window: 100_000 },
      agent_limits: {
        context_window: 100_000,
        max_output_tokens: 100_000 - AGENT_COMPACTION_RESERVE_TOKENS,
      },
    });

    for (const { window, context_window, max_output_tokens } of [
      { window: undefined, context_window: 500_000, max_output_tokens: 64_000 },
      { window: 1_048_576, context_window: 500_000, max_output_tokens: 64_000 },
      { window: 200_000, context_window: 200_000, max_output_tokens: 32_000 },
    ]) {
      const acp = {
        ...create_model("antigravity-acp", "fixture-model", {
          context_window: 900_000,
          max_output_tokens: 100_000,
        }),
        provider: "antigravity",
      };
      expect(
        resolve_model_capability(acp, create_pi_model_index([]), providers, {
          get_cached_model_capability: () => (window === undefined ? undefined : { window }),
        }),
      ).toMatchObject({
        agent_config: { context_window: 0, max_output_tokens: 0 },
        agent_limits: { context_window, max_output_tokens },
      });
    }

    expect(adjust_model_thinking_level("MEDIUM", ["DEFAULT", "LOW", "MEDIUM", "HIGH"])).toBe(
      "MEDIUM",
    );
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT", "LOW", "MEDIUM"])).toBe("MEDIUM");
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT", "LOW", "MAX"])).toBe("LOW");
    expect(adjust_model_thinking_level("HIGH", ["DEFAULT"])).toBe("DEFAULT");
    expect(adjust_model_thinking_level("MAX", ["OFF", "LOW", "HIGH"])).toBe("HIGH");
    expect(adjust_model_thinking_level("LOW", ["HIGH", "MAX"])).toBe("HIGH");
  });

  it("专用翻译模型禁用思考档位，Index-Translate 仅官方域名附带专用 UA", () => {
    const index = create_pi_model_index([
      create_entry("fixture-model", { contextWindow: 128_000 }),
    ]);
    const sakura = resolve_model_capability(
      { ...create_model("openai-completions", "fixture-model"), provider: "sakura" },
      index,
      providers,
    );
    expect(sakura).toMatchObject({ reasoning: false, available_thinking_levels: ["DEFAULT"] });
    expect(resolve_pi_thinking_level("HIGH", sakura.available_thinking_levels)).toBe("off");

    const local_idx = resolve_model_capability(
      {
        ...create_model("openai-completions", "fixture-model"),
        provider: "index-translate",
        api_url: "http://127.0.0.1:8000/v1",
      },
      index,
      providers,
    );
    expect(local_idx.request).toEqual({
      default_body: { chat_template_kwargs: { enable_thinking: false } },
    });

    const official_idx = resolve_model_capability(
      {
        ...create_model("openai-completions", "fixture-model"),
        provider: "index-translate",
        api_url: "https://index-translate.bilibili.com/v1",
      },
      index,
      providers,
    );
    expect(official_idx.request).toEqual({
      user_agent: "Index-Translate-Client/1.0",
      default_body: { chat_template_kwargs: { enable_thinking: false } },
    });
  });

  it("按供应商、协议和型号叠加本地规则且不依赖接口地址", () => {
    const reader = {
      resolve: () => providers.resolve("custom"),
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
      ],
    } as const;
    const model = {
      ...create_model("openai-responses", "Alias.V1-FLASH"),
      api_url: "https://proxy.test/v1/responses/",
    };
    const empty = create_pi_model_index([]);
    const res = resolve_model_capability(model, empty, reader);
    expect(res).toMatchObject({
      context_window: 160_000,
      max_tokens: 12_000,
      available_thinking_levels: ["DEFAULT", "OFF", "MEDIUM", "HIGH"],
      request: { responses_audio_format: "audio_url", supports_reasoning_summary: false },
    });
    expect(res.compat).toBeUndefined();
    expect(
      resolve_model_capability({ ...model, protocol: "openai-completions" }, empty, reader).compat,
    ).toEqual({ thinkingFormat: "deepseek" });
    expect(
      resolve_model_capability({ ...model, api_url: "https://other.test/v2" }, empty, reader)
        .context_window,
    ).toBe(160_000);
  });
});
