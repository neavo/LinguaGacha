import { providers } from "../../test/model-provider-fixture";
import { describe, expect, it } from "vitest";

import { read_config_model_records, resolve_model_for_usage } from "./model-config-resolver";

describe("model-config-resolver", () => {
  it("执行用途分别解析命中的模型，可跟随用途未指定时跟随主控模型", () => {
    const config = {
      model_selection: {
        agent: "model-3",
        agent_batch_translation: "model-1",
        agent_media: null,
      },
      models: [{ id: "model-1" }, { id: "model-2" }, { id: "model-3" }],
    };

    expect(resolve_model_for_usage(config, "agent_batch_translation", providers)?.["id"]).toBe(
      "model-1",
    );
    expect(resolve_model_for_usage(config, "agent", providers)?.["id"]).toBe("model-3");
    expect(resolve_model_for_usage(config, "agent_media", providers)?.["id"]).toBe("model-3");
  });

  it("可跟随用途失效时回退主控模型，主控失效时回退到首个可用模型", () => {
    const config = {
      model_selection: { agent: "model-2", agent_batch_translation: "missing" },
      models: [{ id: "model-1" }, { id: "model-2" }],
    };

    expect(resolve_model_for_usage(config, "agent_batch_translation", providers)).toMatchObject({
      id: "model-2",
    });
    expect(
      resolve_model_for_usage(
        { model_selection: { agent: "missing" }, models: config.models },
        "agent",
        providers,
      )?.["id"],
    ).toBe("model-1");
  });

  it("执行用途始终返回领域归一后的 Agent 容量配置", () => {
    const resolved = resolve_model_for_usage(
      {
        model_selection: { agent: "model-1" },
        models: [{ id: "model-1" }],
      },
      "agent",
      providers,
    );

    expect(resolved?.["agent"]).toEqual({
      context_window: 0,
      max_output_tokens: 0,
    });
  });

  it("过滤坏模型项并在没有可用模型时返回空结果", () => {
    expect(
      read_config_model_records({
        models: [null, "bad", ["bad"], { id: "model-1" }],
      }),
    ).toEqual([{ id: "model-1" }]);
    expect(
      resolve_model_for_usage({ models: [] }, "agent_batch_translation", providers),
    ).toBeNull();
  });
});
