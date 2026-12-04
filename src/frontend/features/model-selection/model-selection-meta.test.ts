import { describe, expect, it } from "vitest";

import { find_model_provider_icon, format_model_selection_tooltip } from "./model-selection-meta";

describe("model-selection-meta", () => {
  it("按供应商实例 ID 精确查找图标，未命中或未传 ID 返回 null", () => {
    const icon = { data_url: "data:image/svg+xml;base64,QQ==", monochrome: true };
    const providers = [
      { id: "prov-1", icon },
      { id: "prov-2", icon: null },
    ];
    expect(find_model_provider_icon(providers, "prov-1")).toBe(icon);
    expect(find_model_provider_icon(providers, "prov-2")).toBeNull();
    expect(find_model_provider_icon(providers, "missing")).toBeNull();
    expect(find_model_provider_icon(providers, undefined)).toBeNull();
  });

  it("拼接供应商名、模型标识与可选思考等级并跳过空值", () => {
    expect(
      format_model_selection_tooltip({ provider_name: "OpenAI", model_id: "gpt-4.1" }, "高"),
    ).toBe("OpenAI · gpt-4.1 · 高");
    expect(
      format_model_selection_tooltip({ provider_name: "OpenAI", model_id: "gpt-4.1" }, ""),
    ).toBe("OpenAI · gpt-4.1");
    expect(
      format_model_selection_tooltip({ provider_name: "OpenAI", model_id: "gpt-4.1" }, null),
    ).toBe("OpenAI · gpt-4.1");
  });
});
