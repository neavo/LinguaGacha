import { describe, expect, it } from "vitest";
import { create_batch_task_snapshot, empty_batch_task_progress } from "../domain/batch-task";
import type { AgentEntry, AgentChatChange } from "../shared/agent";
import { AppError } from "../shared/error";
import { CLIJsonStatusReporter } from "./cli-status-reporter";

/** 只通过调用方收到的 JSON 行验证事件协议。 */
function capture() {
  const events: Record<string, unknown>[] = [];
  const reporter = new CLIJsonStatusReporter((line) => events.push(JSON.parse(line)), {
    command: "run",
    prompt: "分析工程",
    outputDir: "/out",
    targetLanguage: "EN",
    configPath: null,
  });
  return { events, reporter };
}

describe("CLIJsonStatusReporter", () => {
  it("忽略草稿与思考，重放条目不重复输出，瞬时工具仍有完整起止记录", () => {
    const { events, reporter } = capture();
    const assistant: AgentEntry = {
      kind: "assistant_message",
      id: "a",
      createdAt: 10,
      status: "success",
      parts: [
        { kind: "thinking", text: "思考" },
        { kind: "text", text: "完成" },
      ],
    };
    const tool: AgentEntry = {
      kind: "tool_call",
      id: "t",
      toolName: "ask_user",
      input: "{}",
      output: ["selected"],
      imageCount: 0,
      createdAt: 10,
      endedAt: 15,
      status: "success",
    };
    const changes: AgentChatChange[] = [
      { type: "doing", doing: "翻译" },
      { type: "entry_upsert", entry: { ...assistant, status: "running" } },
      { type: "entry_upsert", entry: assistant },
      { type: "entry_upsert", entry: tool },
      {
        type: "run_output",
        runOutput: {
          s: { line: "1/2", stdout: "", stderr: "" },
          t: { line: "1/2", stdout: "", stderr: "" },
        },
      },
      {
        type: "entry_upsert",
        entry: { kind: "context_compaction", id: "c", createdAt: 20, status: "running" },
      },
    ];
    reporter.emit_agent_event({
      type: "chat_update",
      revision: 1,
      changes: [...changes, ...changes],
    });
    reporter.emit_finished({ outputs: [] }, [new AppError("file.not_found")]);
    expect(events).toMatchObject([
      { type: "progress", kind: "phase", phase: "翻译" },
      { type: "assistant", text: "完成" },
      { type: "tool", id: "t", status: "running", input: "{}" },
      { type: "tool", id: "t", status: "success", output: ["selected"], duration_ms: 5 },
      { type: "progress", kind: "script_output", entry_id: "s", line: "1/2" },
      { type: "progress", kind: "script_output", entry_id: "t", line: "1/2" },
      { type: "progress", kind: "compaction", status: "running" },
      { type: "finished", status: "error", summary: "完成", error: { code: "file.not_found" } },
    ]);
  });

  it("同类并发批次分别计数，节流期间也立即输出终态", () => {
    const { events, reporter } = capture();
    const batch = {
      ...create_batch_task_snapshot("a", "translation", "agent"),
      status: "running" as const,
      progress: { ...empty_batch_task_progress("item", 4), succeeded: 2, failed: 1 },
    };
    reporter.emit_batch_progress(batch);
    reporter.emit_batch_progress({ ...batch, run_id: "b" });
    const final = { ...batch, progress: { ...batch.progress, succeeded: 3 } };
    reporter.emit_batch_progress(final);
    reporter.emit_batch_progress({ ...final, status: "done" });
    expect(events).toMatchObject([
      { run_id: "a", stats: { pending: 1, percent: 50 } },
      { run_id: "b", status: "running" },
      {
        run_id: "a",
        status: "done",
        stats: { pending: 0, completed: 3, failed: 1 },
      },
    ]);
  });
});
