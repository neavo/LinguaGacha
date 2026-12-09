import { describe, expect, it } from "vitest";

import { apply_request_overrides } from "./llm-payload";
import type { ModelRequestSnapshot } from "./llm-request";

function create_snapshot(overrides: Partial<ModelRequestSnapshot> = {}): ModelRequestSnapshot {
  return {
    provider: "custom",
    provider_id_pi: "",
    auth: "key",
    protocol: "openai-completions",
    api_key: "key",
    endpoint: { base_url: "https://example.test", model_id: "custom-model", error: null },
    model_id: "custom-model",
    headers: {},
    extra_body: {},
    generation: {},
    output_token_limit: 4096,
    speed_level: "DEFAULT",
    thinking_level: "OFF",
    ...overrides,
  };
}

describe("Pi 载荷的产品规则", () => {
  it("通用扩展不修改原对象、按默认体<扩展体优先级合入、DEFAULT 清理控制项，并拒绝非法 SDK 载荷", () => {
    const source = { messages: [], top_p: 0.8, reasoning_effort: "medium" };
    expect(
      apply_request_overrides(
        create_snapshot({ extra_body: { top_p: 0.6, reasoning_effort: "high", custom: true } }),
        source,
      ),
    ).toEqual({ messages: [], top_p: 0.6, reasoning_effort: "high", custom: true });
    expect(source.reasoning_effort).toBe("medium");

    // 供应商默认请求体低于用户 extra_body
    const req_opts = {
      request: { default_body: { chat_template_kwargs: { enable_thinking: false } } },
    };
    expect(
      apply_request_overrides(
        create_snapshot({ thinking_level: "DEFAULT" }),
        { messages: [] },
        req_opts,
      ),
    ).toEqual({ messages: [], chat_template_kwargs: { enable_thinking: false } });
    expect(
      apply_request_overrides(
        create_snapshot({
          thinking_level: "DEFAULT",
          extra_body: { chat_template_kwargs: { enable_thinking: true } },
        }),
        { messages: [] },
        req_opts,
      ),
    ).toEqual({ messages: [], chat_template_kwargs: { enable_thinking: true } });

    // DEFAULT 移除自动思考控制与嵌套 compat 控制项，再应用用户扩展
    expect(
      apply_request_overrides(
        create_snapshot({ thinking_level: "DEFAULT", extra_body: { reasoning_effort: "high" } }),
        {
          messages: [],
          reasoning: { effort: "low" },
          reasoning_effort: "low",
          chat_template_args: { effort: "high", tool_format: "json" },
          thinking_budget_tokens: 1024,
        },
        {
          compat: {
            chatTemplateArgs: { effort: { $var: "thinking.effort" }, tool_format: "json" },
            thinkingTokenBudgetField: "thinking_budget_tokens",
          },
        },
      ),
    ).toEqual({
      messages: [],
      reasoning_effort: "high",
      chat_template_args: { tool_format: "json" },
    });

    for (const [protocol, payload] of [
      ["openai-completions", null],
      ["google-generative-ai", { contents: [] }],
      ["openai-responses", { input: null }],
    ] as const) {
      expect(() => apply_request_overrides(create_snapshot({ protocol }), payload)).toThrow(
        expect.objectContaining({ code: "runtime.internal_invariant" }),
      );
    }
  });

  it("Responses 归一指令角色、按策略清理摘要、保留用户 reasoning 覆盖权并映射速度档位", () => {
    const source = {
      input: [
        { role: "system", content: "rules" },
        { role: "user", content: "hello" },
      ],
      reasoning: { effort: "low", summary: "auto", custom: true },
      include: ["reasoning.encrypted_content"],
    };
    const orig = structuredClone(source);
    expect(
      apply_request_overrides(
        create_snapshot({ protocol: "openai-responses", thinking_level: "LOW" }),
        source,
        { request: { supports_reasoning_summary: false } },
      ),
    ).toEqual({
      input: [
        { role: "developer", content: "rules" },
        { role: "user", content: "hello" },
      ],
      reasoning: { effort: "low", custom: true },
      include: ["reasoning.encrypted_content"],
    });
    expect(source).toEqual(orig);

    // 用户 reasoning 扩展拥有最终覆盖权；速度档位支持 key 与 siwc 且可被扩展覆盖
    expect(
      apply_request_overrides(
        create_snapshot({
          protocol: "openai-responses",
          thinking_level: "LOW",
          extra_body: { reasoning: { effort: "high", summary: "detailed" } },
        }),
        { input: [], reasoning: { effort: "low", summary: "auto" } },
        { request: { supports_reasoning_summary: false } },
      ),
    ).toEqual({ input: [], reasoning: { effort: "high", summary: "detailed" } });

    for (const [speed_level, expected] of [
      ["DEFAULT", undefined],
      ["FAST", "priority"],
    ] as const) {
      const snap = create_snapshot({ protocol: "openai-responses", speed_level });
      for (const s of [snap, { ...snap, provider: "chatgpt", auth: "siwc" as const }]) {
        const out = apply_request_overrides(s, {
          input: [],
          service_tier: "auto",
          stream: true,
          store: false,
        });
        if (expected === undefined) expect(out).not.toHaveProperty("service_tier");
        else expect(out.service_tier).toBe(expected);
      }
      expect(
        apply_request_overrides({ ...snap, extra_body: { service_tier: "custom" } }, { input: [] })
          .service_tier,
      ).toBe("custom");
    }
  });

  it("Anthropic 保留原生思考并清理采样、显式关闭删 effort、默认允许扩展接管且忽略速度档位", () => {
    expect(
      apply_request_overrides(
        create_snapshot({
          protocol: "anthropic-messages",
          speed_level: "FAST",
          generation: { top_p_custom_enable: true, top_p: 0.8 },
          extra_body: {
            thinking: { type: "enabled", budget_tokens: 4096 },
            output_config: { effort: "low", format: { type: "json_schema" } },
            top_p: 0.9,
          },
        }),
        {
          messages: [],
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
          temperature: 0.4,
        },
      ),
    ).toEqual({
      messages: [],
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: { type: "json_schema" } },
    });

    expect(
      apply_request_overrides(
        create_snapshot({
          protocol: "anthropic-messages",
          generation: { top_p_custom_enable: true, top_p: 0.8 },
          extra_body: { output_config: { effort: "high", format: { type: "json_schema" } } },
        }),
        { thinking: { type: "disabled" } },
        { one_shot_signal: new AbortController().signal },
      ),
    ).toEqual({
      thinking: { type: "disabled" },
      output_config: { format: { type: "json_schema" } },
      top_p: 0.8,
    });

    expect(
      apply_request_overrides(
        create_snapshot({
          protocol: "anthropic-messages",
          thinking_level: "DEFAULT",
          extra_body: { thinking: { type: "adaptive" } },
        }),
        {
          thinking: { type: "disabled" },
          output_config: { effort: "high", format: { type: "json_schema" } },
        },
      ),
    ).toEqual({
      thinking: { type: "adaptive" },
      output_config: { format: { type: "json_schema" } },
    });
  });

  it("Google 按产品约定处理单次上限/采样/安全设置/取消信号，Agent 保留工具和生成预算", () => {
    const signal = new AbortController().signal;
    for (const limit of [0, 2048]) {
      const res = apply_request_overrides(
        create_snapshot({
          protocol: "google-generative-ai",
          speed_level: "FAST",
          output_token_limit: limit,
          generation: { top_p_custom_enable: true, top_p: 0.8 },
          extra_body: {
            thinkingConfig: { thinkingBudget: 777 },
            abortSignal: "bad",
            responseMimeType: "application/json",
          },
        }),
        {
          contents: [],
          config: { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "HIGH" } },
        },
        { one_shot_signal: signal },
      );
      expect(res).toMatchObject({
        contents: [],
        config: {
          topP: 0.8,
          thinkingConfig: { thinkingLevel: "HIGH" },
          abortSignal: signal,
          responseMimeType: "application/json",
          safetySettings: expect.arrayContaining([
            expect.objectContaining({ threshold: "BLOCK_NONE" }),
          ]),
        },
      });
      expect(res).not.toHaveProperty("service_tier");
      if (limit === 0) expect(res).not.toHaveProperty("config.maxOutputTokens");
      else expect(res).toHaveProperty("config.maxOutputTokens", limit);
    }

    const agent_src = {
      contents: [],
      config: {
        tools: [{ functionDeclarations: [] }],
        thinkingConfig: { thinkingLevel: "HIGH" },
        maxOutputTokens: 8192,
      },
    };
    expect(
      apply_request_overrides(
        create_snapshot({
          protocol: "google-generative-ai",
          extra_body: { thinkingConfig: { thinkingBudget: 777 }, custom: true },
        }),
        agent_src,
      ),
    ).toEqual({ ...agent_src, config: { ...agent_src.config, custom: true } });
  });
});
