import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { empty_batch_task_progress } from "../../../domain/batch-task";
import { AppError } from "../../../shared/error";
import { agent_tool_call } from "../../../test/agent-tool-fixture";
import { BatchTaskCompletionError } from "../../batch-task/batch-task-runtime";
import { create_agent_batch_item_translation_tool } from "./batch-item-translation";

describe("Agent 条目批量翻译工具", () => {
  it("顺序工具校验筛选参数、传递 thinking_downgrade 默认值并等待完成", async () => {
    const pending = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      await pending.promise;
      return { status: "done" as const, run_id: "translation", progress: null };
    });
    const tool = create_agent_batch_item_translation_tool(run);
    expect(tool.executionMode).toBe("sequential");
    const validate = (args: unknown) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "batch",
        name: tool.name,
        arguments: args,
      } as ToolCall);

    const request = { item_ids: [1, 2], item_statuses: ["NONE"] };
    expect(validate(request)).toEqual(request);
    expect(validate({ item_statuses: ["PROCESSED", "EXCLUDED"] })).toEqual({
      item_statuses: ["PROCESSED", "EXCLUDED"],
    });
    const from_file = { targets_file: "work/targets.json", item_statuses: ["NONE"] };
    expect(validate(from_file)).toEqual(from_file);
    for (const invalid of [
      { item_ids: [] },
      { targets_file: "" },
      { item_statuses: [] },
      { item_ids: [0] },
      { item_ids: [1.5] },
      { item_ids: [Number.MAX_SAFE_INTEGER + 1] },
      { item_statuses: ["ALL"] },
      { item_statuses: ["ERROR"] },
    ]) {
      expect(() => validate(invalid)).toThrow();
    }

    const signal = new AbortController().signal;
    for (const invalid of [{}, { item_ids: [1], targets_file: from_file.targets_file }]) {
      await expect(
        tool.execute(invalid, ...agent_tool_call("invalid", signal)),
      ).rejects.toMatchObject({
        details: { code: "request.validation_failed" },
      });
    }
    expect(run).not.toHaveBeenCalled();

    const result = tool.execute(request, ...agent_tool_call("batch", signal));
    await Promise.resolve();
    expect(run).toHaveBeenCalledWith(request, true, signal);
    pending.resolve();
    expect((await result).details).toEqual({ status: "done", items: null, usage: null });

    await tool.execute(
      { ...from_file, thinking_downgrade: false },
      ...agent_tool_call("batch", signal),
    );
    expect(run).toHaveBeenLastCalledWith(from_file, false, signal);
  });

  it("正常、停止、零目标与完成异常回执均准确统计条目与用量，异常不覆盖原因 status", async () => {
    const cause = new AppError("model.provider_failed", {
      message: "reasoning effort is not supported",
      public_details: { status: 400 },
    });
    for (const status of ["done", "stopped", "error"] as const) {
      const summary = {
        status,
        ...(status === "done" ? {} : { stop_source: "user" as const }),
        run_id: "translation",
        progress: {
          ...empty_batch_task_progress("item", status === "done" ? 8 : 10),
          succeeded: 6,
          failed: 2,
          time: 12.5,
          input_tokens: 1000,
          reasoning_tokens: 200,
          output_tokens: 300,
        },
      };
      const failure = new BatchTaskCompletionError(summary, cause);
      const tool = create_agent_batch_item_translation_tool(async () => {
        if (status === "error") throw failure;
        return summary;
      });
      const res = tool.execute({ item_ids: [1] }, ...agent_tool_call("batch"));
      const stats = {
        items: {
          total: status === "done" ? 8 : 10,
          succeeded: 6,
          failed: 2,
          unfinished: status === "done" ? 0 : 2,
        },
        usage: {
          elapsed_seconds: 12.5,
          input_tokens: 1000,
          reasoning_tokens: 200,
          output_tokens: 300,
          total_tokens: 1500,
        },
      };
      if (status === "error") {
        await expect(res).rejects.toMatchObject({
          details: { code: "model.provider_failed", status: 400, stop_source: "user", ...stats },
          severity: "warning",
          cause: failure,
        });
      } else {
        expect((await res).details).toEqual({
          status,
          ...(status === "done" ? {} : { stop_source: "user" }),
          ...stats,
        });
      }
    }

    const zero_tool = create_agent_batch_item_translation_tool(async () => ({
      status: "done",
      run_id: "translation",
      progress: empty_batch_task_progress("item", 0),
    }));
    expect(
      (await zero_tool.execute({ item_ids: [1] }, ...agent_tool_call("z"))).details,
    ).toMatchObject({
      items: { total: 0, succeeded: 0, failed: 0, unfinished: 0 },
      usage: { total_tokens: 0 },
    });
  });
});
