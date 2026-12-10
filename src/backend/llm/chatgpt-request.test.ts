import { describe, expect, it } from "vitest";
import { apply_chatgpt_payload, observe_chatgpt_request } from "./chatgpt-request";

describe("ChatGPT 请求边界", () => {
  it("包装 function/custom 工具并补齐匹配的 tool_choice，拒绝禁用字段与不受支持工具", () => {
    const wrapped = apply_chatgpt_payload(
      {
        store: false,
        stream: true,
        input: [{ role: "developer", content: "guide" }],
        max_output_tokens: 100,
        temperature: 1,
        tools: [
          { type: "function", name: "translate" },
          { type: "custom", name: "format" },
          {
            type: "namespace",
            name: "external",
            description: "Ext",
            tools: [{ type: "function", name: "translate" }],
          },
          { type: "web_search" },
        ],
        tool_choice: { type: "custom", name: "format" },
      },
      { reasoning: { effort: "high" } },
    );
    expect(wrapped).toMatchObject({
      store: false,
      stream: true,
      reasoning: { effort: "high" },
      tool_choice: { type: "custom", name: "format", namespace: "linguagacha" },
      tools: [
        { type: "namespace", name: "external" },
        { type: "web_search" },
        {
          type: "namespace",
          name: "linguagacha",
          description: expect.stringMatching(/\S/),
          tools: [
            { type: "function", name: "translate" },
            { type: "custom", name: "format" },
          ],
        },
      ],
    });
    expect(wrapped).not.toHaveProperty("max_output_tokens");
    expect(wrapped).not.toHaveProperty("temperature");

    // 未匹配或已带 namespace 的 tool_choice 与无顶层函数的追加工具均原样保留
    for (const tool_choice of [
      { type: "function", name: "other" },
      { type: "custom", name: "translate" },
      { type: "function", name: "translate", namespace: "external" },
    ]) {
      expect(
        apply_chatgpt_payload(
          {
            store: false,
            stream: true,
            input: [],
            tools: [{ type: "function", name: "translate" }],
            tool_choice,
          },
          {},
        )["tool_choice"],
      ).toEqual(tool_choice);
    }
    const additional = {
      store: false,
      stream: true,
      input: [
        {
          type: "additional_tools",
          tools: [{ type: "function", name: "translate", parameters: {} }],
        },
      ],
      tools: [{ type: "web_search" }],
      tool_choice: { type: "function", name: "translate" },
    };
    expect(apply_chatgpt_payload(additional, {})).toEqual(additional);

    // 拒绝禁用扩展字段与不支持的工具类型
    expect(() => apply_chatgpt_payload(wrapped, { temperature: 0 })).toThrowError(
      expect.objectContaining({ code: "model.provider_failed" }),
    );
    expect(() => apply_chatgpt_payload(wrapped, { store: true })).toThrow();
    for (const tool of [null, { type: "file_search" }]) {
      expect(() =>
        apply_chatgpt_payload({ store: false, stream: true, input: [], tools: [tool] }, {}),
      ).toThrowError(
        expect.objectContaining({
          code: "model.provider_failed",
          diagnostic_context: expect.objectContaining({ retryable: false }),
        }),
      );
    }
  });

  it("区分 SSE 与 HTTP 429 额度耗尽（不可重试）与临时不可用（可重试）", async () => {
    const obs = observe_chatgpt_request();
    await obs.options.onProviderStreamEvent?.(
      {
        type: "response.failed",
        response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
      },
      {} as never,
    );
    expect(obs.failure()).toMatchObject({ retryable: false });
    await obs.options.onProviderStreamEvent?.(
      {
        type: "response.failed",
        response: { error: { code: "subscription_sharing_usage_unavailable" } },
      },
      {} as never,
    );
    expect(obs.failure()).toMatchObject({ retryable: true });

    const workplace = observe_chatgpt_request(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "subscription_sharing_workplace_individual_usage_limit_exceeded",
              message: "Workspace limit reached",
            },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    );
    await workplace.options.fetch?.("https://api.openai.com/v1/responses");
    expect(workplace.failure()).toMatchObject({ retryable: false });
  });
});
