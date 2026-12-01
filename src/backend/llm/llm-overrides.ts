import type {
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  AnthropicMessagesCompat,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";

import type { ModelProtocol } from "../../domain/model";

/** 按协议约束 SDK 兼容参数，避免将其他协议的字段用于当前请求。 */
type ModelProtocolCompat = {
  "openai-completions": OpenAICompletionsCompat;
  "openai-responses": OpenAIResponsesCompat;
  "anthropic-messages": AnthropicMessagesCompat;
  "google-generative-ai": never;
  "google-vertex": never;
  "mistral-conversations": never;
  "antigravity-acp": never;
  sakura: OpenAICompletionsCompat;
};

/** 按模型族与协议补齐能力和请求规则，适用于所有接入地址。 */
export type ModelCapabilityOverride = Readonly<{
  model_id: string;
  protocols: {
    readonly [Format in ModelProtocol]?: Readonly<{
      reasoning?: boolean;
      thinking_level_map?: ThinkingLevelMap;
      compat?: ModelProtocolCompat[Format];
    }>;
  };
}>;

/** 补齐 Pi 内置目录缺失或落后的事实，上游补齐并验证后删除对应修正。 */
export const MODEL_CAPABILITY_OVERRIDES: readonly ModelCapabilityOverride[] = Object.freeze([
  // Pi 按 xAI 端点禁用 Chat Completions 的 `reasoning_effort`，这两个模型需显式启用。
  {
    model_id: "grok-4.6",
    protocols: {
      "openai-completions": {
        compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
      },
    },
  },
  {
    model_id: "grok-4.7",
    protocols: {
      "openai-completions": {
        compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
      },
    },
  },
  // 第三方模型别名沿用官方 `deepseek-flash` 等级，null 显式关闭 Pi 的默认等级回退。
  {
    model_id: "deepseek-v4.1-flash",
    protocols: {
      "openai-completions": {
        reasoning: true,
        thinking_level_map: {
          off: "none", // 显式覆盖第三方模板的 `off: null`，恢复关闭思考。
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: null,
          max: "max",
        },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true, // Pi 可能按中转端点禁用 effort，模型修正须显式启用。
          maxTokensField: "max_tokens",
          requiresReasoningContentOnAssistantMessages: true,
          thinkingFormat: "deepseek",
          supportsStrictMode: true,
        },
      },
      "openai-responses": {
        reasoning: true,
        thinking_level_map: {
          off: "none",
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: null,
          max: "max",
        },
      },
    },
  },
  {
    model_id: "doubao-seed",
    protocols: {
      "openai-completions": {
        reasoning: true,
        thinking_level_map: {
          off: "minimal", // 豆包以 minimal 表达关闭思考，产品不另设同义等级。
          minimal: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: null,
          max: null,
        },
        compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
      },
      "openai-responses": {
        reasoning: true,
        thinking_level_map: {
          off: "minimal",
          minimal: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: null,
          max: null,
        },
      },
    },
  },
]);
