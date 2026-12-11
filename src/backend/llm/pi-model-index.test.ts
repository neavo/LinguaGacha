import { expect, it } from "vitest";
import {
  create_pi_model_index,
  valid_compat,
  valid_thinking_level_map,
  type PiCatalogModel,
} from "./pi-model-index";

it("按末段有效 ID 精确匹配优先，分隔别名保留最长且唯一 ID 的所有供应商记录", () => {
  const standard = model("chat-pro");
  const large = model("chat-pro-large");
  const mirror = { ...large, id: "org/team/Chat-Pro-Large", provider: "hosted" };
  const index = create_pi_model_index([
    standard,
    model("model-one"),
    model("model-two"),
    large,
    mirror,
  ]);

  expect(index.match_models(" CHAT-PRO ")).toEqual([standard]);
  expect(index.match_models("chat-pro-large")).toEqual([large, mirror]);
  expect(index.match_models("vendor/chat-pro-large-fast")).toEqual([large, mirror]);
  expect(index.match_models("chat-pro2")).toEqual([]);
  expect(index.match_models("model-one+model-two")).toEqual([]);
  expect(index.match_models("vendor/")).toEqual([]);
});

it("pi-schema 校验思考档位映射与协议 compat，并按来源区分未知字段与未知协议", () => {
  expect(valid_thinking_level_map({ off: null, high: "high" })).toBe(true);
  expect(valid_thinking_level_map({ high: 3 })).toBe(false);

  expect(valid_compat("openai-completions", { supportsStore: false, futureOption: 1 })).toBe(true);
  expect(valid_compat("openai-completions", { supportsStore: false, futureOption: 1 }, true)).toBe(
    false,
  );
  expect(valid_compat("openai-completions", { supportsStore: "yes" })).toBe(false);
  expect(valid_compat("future-api", { anyFlag: true })).toBe(true);
  expect(valid_compat("future-api", { anyFlag: true }, true)).toBe(false);
});

/** 自有模型记录只用于验证名称匹配，与实际供应商目录版本无关。 */
function model(id: string): PiCatalogModel {
  return {
    id,
    provider: "fixture",
    api: "openai-responses",
    reasoning: false,
    contextWindow: 100,
    maxTokens: 20,
  };
}
