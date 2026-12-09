import { describe, expect, it } from "vitest";
import { CLIJsonStatusReporter } from "./cli-status-reporter";

const TIMESTAMP = "2026-05-19T10:00:00.000Z";

function create_reporter() {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    reporter: new CLIJsonStatusReporter({
      command: "translate",
      now: () => new Date(TIMESTAMP),
      writeLine: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
    }),
  };
}

describe("CLIJsonStatusReporter", () => {
  it("去重输出 started/progress/finished JSONL 生命周期并计算 pending", () => {
    const { events, reporter } = create_reporter();
    reporter.emit_started();
    reporter.emit_started();
    reporter.emit_progress({ status: "running", progress: null });
    reporter.emit_progress({ status: "running", progress: { total: 4, succeeded: 2, failed: 1 } });
    reporter.emit_progress({ status: "stopping", progress: { total: 4, succeeded: 2, failed: 1 } });
    reporter.emit_finished("done");
    reporter.emit_finished("done");

    expect(events).toEqual([
      { type: "started", command: "translate", timestamp: TIMESTAMP },
      {
        type: "progress",
        command: "translate",
        status: "running",
        timestamp: TIMESTAMP,
        stats: { total: 4, skipped: 0, failed: 1, completed: 2, pending: 1, percent: 50 },
      },
      { type: "finished", command: "translate", status: "done", timestamp: TIMESTAMP },
    ]);
  });

  it("失败结束时自动补发 started 并只暴露错误消息", () => {
    const { events, reporter } = create_reporter();
    reporter.emit_finished("error", new Error("导出失败"));
    expect(events).toEqual([
      { type: "started", command: "translate", timestamp: TIMESTAMP },
      {
        type: "finished",
        command: "translate",
        status: "error",
        timestamp: TIMESTAMP,
        error: { message: "导出失败" },
      },
    ]);
  });
});
