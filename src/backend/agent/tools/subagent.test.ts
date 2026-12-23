import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { create_agent_subagent_tool } from "./subagent";

const FAKE_API = {} as ToolExecutionApi;
const FAKE_SIGNAL = new AbortController().signal;
const FAKE_CONTEXT = withAbortSignal(FAKE_SIGNAL, BACKGROUND_CONTEXT);

describe("subagent 工具契约", () => {
  it("声明并行执行模式，拒绝空白指令并按终态透传 isError 与结构化 JSON 回执", async () => {
    const run = vi.fn();
    const tool = create_agent_subagent_tool(run);
    expect(tool.name).toBe("subagent");
    expect(tool.executionMode).toBe("parallel");

    // 纯空白指令必须在进入并发池之前被契约拒绝。
    await expect(tool.execute({ prompt: "  \n\t " }, FAKE_API, FAKE_CONTEXT)).rejects.toMatchObject(
      {
        details: { code: "invalid_subagent_prompt" },
      },
    );
    expect(run).not.toHaveBeenCalled();

    // 正常完成（含截断落盘字段）返回严格 JSON，不置 isError。
    const completed = {
      status: "completed" as const,
      agent: "yuzu" as const,
      work_dir: "work/subagents/yuzu-1",
      result: "分析完成",
      result_file: "work/subagents/yuzu-1/result.md",
      truncated: true,
    };
    run.mockResolvedValueOnce(completed);
    const ok = await tool.execute({ prompt: "  核对第 1 章  " }, FAKE_API, FAKE_CONTEXT);
    expect(run).toHaveBeenCalledWith("核对第 1 章", FAKE_API, FAKE_CONTEXT.abortSignal);
    expect(ok.isError).toBeUndefined();
    expect(ok.details).toEqual(completed);

    // `turn_limit` 与 `stopped` 作为结构化终态交主代理回收，不标记工具错误。
    for (const status of ["turn_limit", "stopped"] as const) {
      const non_error = {
        status,
        agent: "serena" as const,
        work_dir: `work/subagents/serena-${status}`,
        result: "已阶段性收敛",
      };
      run.mockResolvedValueOnce(non_error);
      const res = await tool.execute({ prompt: "核对设定" }, FAKE_API, FAKE_CONTEXT);
      expect(res.isError).toBeUndefined();
      expect(res.details).toEqual(non_error);
    }

    // 子代理失败时向模型显式标记 isError: true，并保留失败原因与专属目录。
    const failed = {
      status: "failed" as const,
      agent: "rin" as const,
      work_dir: "work/subagents/rin-2",
      result: "",
      error: "upstream timeout",
    };
    run.mockResolvedValueOnce(failed);
    const err = await tool.execute({ prompt: "检索设定" }, FAKE_API, FAKE_CONTEXT);
    expect(err.isError).toBe(true);
    expect(err.details).toEqual(failed);
  });
});
