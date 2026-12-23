import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_MAX_CONCURRENCY } from "../../../shared/agent-subagent";
import type { AgentSubagentToolResult } from "../agent-subagent";
import { create_agent_subagent_tool } from "./subagent";

const FAKE_API = {} as ToolExecutionApi;
const FAKE_SIGNAL = new AbortController().signal;
const FAKE_CONTEXT = withAbortSignal(FAKE_SIGNAL, BACKGROUND_CONTEXT);

/** 构造最小子代理单项回执，避免在契约测试中堆砌无关透传字段。 */
const sub_result = (
  status: AgentSubagentToolResult["status"],
  index: number,
  error?: string,
): AgentSubagentToolResult => ({
  status,
  agent: "yuzu",
  work_dir: `work/subagents/yuzu-${index}`,
  result: status === "completed" ? `ok-${index}` : "",
  ...(error === undefined ? {} : { error }),
});

describe("subagent 工具契约", () => {
  it("声明顺序执行模式，拦截非法批次与已取消信号，并仅在全批失败时置 isError", async () => {
    const run = vi.fn();
    const tool = create_agent_subagent_tool(run);
    expect(tool.executionMode).toBe("sequential"); // 多批调用顺次执行以守住单工程并发上限

    // 空数组、含空白项与超并发上限均在启动任何子会话前拒绝。
    for (const invalid of [
      [],
      ["有效任务", "  \n\t "],
      Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY + 1 }, (_, i) => `任务${i + 1}`),
    ]) {
      await expect(
        tool.execute({ prompts: invalid }, FAKE_API, FAKE_CONTEXT),
      ).rejects.toMatchObject({ details: { code: "invalid_subagent_prompt" } });
    }

    // 调用前已取消时直接中止，不启动子代理。
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      tool.execute(
        { prompts: ["核对"] },
        FAKE_API,
        withAbortSignal(aborted.signal, BACKGROUND_CONTEXT),
      ),
    ).rejects.toThrow("cancelled");
    expect(run).not.toHaveBeenCalled();

    // 正常批派发对每条指令 trim 后透传，返回 `{ results }` 且不置 isError。
    const ok_batch = [sub_result("completed", 1), sub_result("turn_limit", 2)];
    run.mockResolvedValueOnce(ok_batch);
    const ok = await tool.execute(
      { prompts: ["  核对第 1 片  ", "\t核对第 2 片\n"] },
      FAKE_API,
      FAKE_CONTEXT,
    );
    expect(run).toHaveBeenCalledWith(["核对第 1 片", "核对第 2 片"], FAKE_API, FAKE_SIGNAL);
    expect(ok.isError).toBeUndefined();
    expect(ok.details).toEqual({ results: ok_batch });

    // 部分失败保持非错误回执，交由主代理仅局部重派失败分片。
    const partial_batch = [
      sub_result("completed", 3),
      sub_result("failed", 4, "upstream timeout"),
      sub_result("stopped", 5),
    ];
    run.mockResolvedValueOnce(partial_batch);
    const partial = await tool.execute({ prompts: ["片1", "片2", "片3"] }, FAKE_API, FAKE_CONTEXT);
    expect(partial.isError).toBeUndefined();
    expect(partial.details).toEqual({ results: partial_batch });

    // 全批失败时显式标记 isError: true，并保留完整结构化失败回执。
    const failed_batch = [
      sub_result("failed", 6, "network error"),
      sub_result("failed", 7, "disk error"),
    ];
    run.mockResolvedValueOnce(failed_batch);
    const err = await tool.execute({ prompts: ["片1", "片2"] }, FAKE_API, FAKE_CONTEXT);
    expect(err.isError).toBe(true);
    expect(err.details).toEqual({ results: failed_batch });
  });
});
