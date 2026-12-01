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
  it("容量聚合后应用产品输出上限，跨供应商容量不赋予思考能力", () => {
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

  it("思考挡位只取当前目录供应商的完整型号，兼容字段仅用于对应协议", () => {
    const entry: PiCatalogModel = {
      ...create_catalog_model("Fixture"),
      api: "openai-completions",
      thinkingLevelMap: { low: null, max: "max" },
      compat: { thinkingFormat: "deepseek" },
    };
    const catalog = create_pi_model_index([entry]);
    const model = { ...create_model("openai-completions", entry.id), provider: "openai" as const };
    const levels = ["DEFAULT", "OFF", "MEDIUM", "HIGH", "MAX"];
    expect(resolve_model_capability(model, catalog)).toMatchObject({
      available_thinking_levels: levels,
      compat: entry.compat,
    });
    const responses = resolve_model_capability({ ...model, protocol: "openai-responses" }, catalog);
    expect(responses.available_thinking_levels).toEqual(levels);
    expect(responses.compat).toBeUndefined();
    for (const other of [
      { ...model, model_id: "fixture" },
      { ...model, model_id: "vendor/Fixture" },
      { ...model, provider: "custom" as const },
    ]) {
      expect(resolve_model_capability(other, catalog).available_thinking_levels).toEqual([
        "DEFAULT",
      ]);
    }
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
      provider: protocol === "sakura" ? "sakura" : "custom",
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
