import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import { create_agent_ask_user_tool } from "./ask-user";

it("ask_user 规范化单题选项并返回宿主决定，拒绝越界数量、多余字段、重复 ID 与空白描述", async () => {
  const wait_for_answer = vi.fn(async () => ({
    outcome: "selected" as const,
    optionId: "focused",
  }));
  const tool = create_agent_ask_user_tool({ wait_for_answer });
  const call = (args: unknown) =>
    validateToolArguments(tool, {
      type: "toolCall",
      id: "q",
      name: "ask_user",
      arguments: args,
    } as ToolCall);

  const params = {
    prompt: "  选择处理范围  ",
    description: "  背景说明  ",
    options: [
      { id: " focused ", label: " 局部处理 " },
      { id: "complete", label: "完整处理" },
    ],
  };
  call(params);
  expect((await tool.execute(params, ...agent_tool_call("q1"))).details).toEqual({
    outcome: "selected",
    optionId: "focused",
  });
  expect(wait_for_answer).toHaveBeenCalledWith(
    "q1",
    {
      prompt: "选择处理范围",
      description: "背景说明",
      options: [
        { id: "focused", label: "局部处理" },
        { id: "complete", label: "完整处理" },
      ],
    },
    undefined,
  );

  expect(() => call({ prompt: "问题", options: [{ id: "only", label: "唯一" }] })).not.toThrow();
  for (const invalid of [
    { prompt: "问题", options: [] },
    {
      prompt: "问题",
      options: Array.from({ length: 4 }, (_, i) => ({ id: `o${i}`, label: `项${i}` })),
    },
    { prompt: "问题", options: [{ id: "a", label: "项", description: "多余" }] },
  ]) {
    expect(() => call(invalid)).toThrow();
  }
  await expect(
    tool.execute(
      {
        prompt: "问题",
        options: [
          { id: "same", label: "一" },
          { id: "same", label: "二" },
        ],
      },
      ...agent_tool_call("q2"),
    ),
  ).rejects.toThrow('"code":"invalid_question"');
  await expect(
    tool.execute(
      { prompt: "问题", description: "  ", options: [{ id: "a", label: "一" }] },
      ...agent_tool_call("q3"),
    ),
  ).rejects.toThrow('"code":"invalid_question"');
});
