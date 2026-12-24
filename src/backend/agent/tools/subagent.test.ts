import { expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_MAX_CONCURRENCY } from "../../../shared/agent-subagent";
import { create_agent_subagent_tool } from "./subagent";

const api = {} as ToolExecutionApi;

it("串行受理批次，拒绝越界、空白和已取消的委派", async () => {
  const run = vi.fn();
  const tool = create_agent_subagent_tool(run);
  expect(tool.executionMode).toBe("sequential"); // 不同批次不能争用同一角色
  for (const prompts of [
    [],
    ["核对", "  "],
    Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY + 1 }, () => "核对"),
  ]) {
    await expect(tool.execute({ prompts }, api, BACKGROUND_CONTEXT)).rejects.toMatchObject({
      details: { code: "invalid_subagent_prompt" },
    });
  }
  const context = withAbortSignal(AbortSignal.abort(new Error("cancelled")), BACKGROUND_CONTEXT);
  await expect(tool.execute({ prompts: ["核对"] }, api, context)).rejects.toThrow("cancelled");
  expect(run).not.toHaveBeenCalled();
});

it("全批失败时仍交付每项回执，达到轮次上限允许主控回收成果", async () => {
  const failed = {
    status: "failed",
    agent: "rin",
    work_dir: "work/rin",
    result: "",
    error: "timeout",
  } as const;
  const limited = {
    status: "turn_limit",
    agent: "yuzu",
    work_dir: "work/yuzu",
    result: "部分成果",
  } as const;
  const run = vi
    .fn()
    .mockResolvedValueOnce([failed, failed])
    .mockResolvedValueOnce([failed, limited]);
  const tool = create_agent_subagent_tool(run);
  const input = { prompts: [" 核对甲 ", " 核对乙 "] };
  const result = await tool.execute(input, api, BACKGROUND_CONTEXT);
  expect(run.mock.calls[0]![0]).toEqual(["核对甲", "核对乙"]);
  expect(result).toMatchObject({ isError: true, details: { results: [failed, failed] } });
  expect((await tool.execute(input, api, BACKGROUND_CONTEXT)).isError).toBeUndefined();
});
