import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LogAppendPayload } from "../../shared/log";
import { LogManager } from "../log/log-manager";
import {
  AgentRuntimeLog,
  normalize_agent_tool_log_output,
  type AgentLogContent,
} from "./agent-runtime-log";
import { agent_tool_result } from "./tool-definition";

const REC = { byTaskId: 1 as TaskId };
const tool_msg = (id: string, extra: Partial<ToolResultMessage> = {}): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "fixture_tool",
  content: [],
  isError: false,
  timestamp: Date.now(),
  ...extra,
});

describe("AgentRuntimeLog", () => {
  afterEach(() => vi.useRealTimers());

  it("工具输出规范化脱敏图片字节并保留独有 details；日志按等级路由控制台、去重刷新并隔离 run_id", () => {
    const img = normalize_agent_tool_log_output(
      {
        toolName: "fixture_tool",
        content: [
          { type: "text", text: '{"path":"a.webp"}' },
          { type: "image", mimeType: "image/webp", data: "secret-bytes" },
        ],
        details: { path: "a.webp" },
      },
      "success",
    );
    expect(JSON.stringify(img)).not.toContain("secret-bytes");
    const rich = {
      content: [{ type: "text" as const, text: "正文" }],
      details: { truncated: true },
    };
    expect(
      normalize_agent_tool_log_output({ toolName: "fixture_tool", ...rich }, "success"),
    ).toEqual({ kind: "content", ...rich });

    // 成功时只存技能元数据和 UTF-8 字节数，失败时保留诊断正文。
    const metadata = { name: "demo", path: "SKILL.md", source: "builtin" };
    const details = { ...metadata, content: "正文" };
    const skill = { toolName: "read_skill", details, content: agent_tool_result(details).output };
    expect(normalize_agent_tool_log_output(skill, "success")).toEqual({
      kind: "json",
      value: { ...metadata, bytes: Buffer.byteLength(details.content) },
    });
    expect(normalize_agent_tool_log_output(skill, "error")).toEqual({
      kind: "json",
      value: details,
    });

    const append = vi.fn<(p: LogAppendPayload) => void>();
    const log = new AgentRuntimeLog({ append }, "chat-test");
    log.begin_run("round", "prompt");
    for (const level of ["debug", "info", "warning", "error", "fatal"] as const) {
      log.record_tool_start({ id: level, name: "fixture_tool", arguments: {} }, Date.now());
      log.record_tool_diagnostic(REC.byTaskId, {
        toolCallId: level,
        toolName: "fixture_tool",
        level,
      });
      log.record_tool_result(REC, tool_msg(level, { isError: true }));
    }
    log.handle_event({ type: "compaction_start", reason: "threshold", task_id: 1 });
    log.handle_event({
      type: "compaction_end",
      reason: "threshold",
      task_id: 1,
      status: "error",
      error: "err",
    });
    log.report_failure("cleanup", new Error("cleanup"));
    log.finish_run("stopped", { stop_reason: "user" });
    log.begin_run("round", "continue");
    log.finish_run("success");
    expect(append).not.toHaveBeenCalled();

    log.flush();
    expect(append.mock.calls.filter(([p]) => p.targets?.console).map(([p]) => p.level)).toEqual([
      "warning",
      "error",
      "fatal",
      "error",
      "warning",
    ]);
    const starts = append.mock.calls
      .map(([p]) => p.content as AgentLogContent)
      .filter((r) => r.event === "run_start");
    expect(starts[0]?.round_id).toBe(starts[1]?.round_id);
    expect(starts[0]?.run_id).not.toBe(starts[1]?.run_id);
    append.mockClear();
    log.flush();
    expect(append).not.toHaveBeenCalled();
  });

  it("并发子会话可复用相同的工具调用 ID，逆序回执各自匹配起点", () => {
    const events: AgentLogContent[] = [];
    const log = new AgentRuntimeLog(
      { append: ({ content }) => events.push(content as AgentLogContent) },
      "chat",
    );
    const call = { id: "same", name: "fixture_tool", arguments: {} };
    const first = { subagent_id: "1", persona: "rin" } as const;
    const second = { subagent_id: "2", persona: "ruri" } as const;
    log.record_tool_start(call, 100, first);
    log.record_tool_start(call, 300, second);
    log.record_tool_result({}, tool_msg(call.id), undefined, second);
    log.record_tool_result({}, tool_msg(call.id), undefined, first);
    log.flush();
    expect(events.filter((event) => event.event === "tool_end")).toMatchObject([
      { ...second, started_at: new Date(300).toISOString() },
      { ...first, started_at: new Date(100).toISOString() },
    ]);
  });

  it("完整工具结果只存一份并隔离突变，经 LogManager 落盘与详情读取一致", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-09-13T00:00:00.000Z");
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "agent-runtime-log-"));
    const console_writer = vi.fn();
    const manager = new LogManager({ logDir: dir.path, consoleWriter: console_writer });
    try {
      const log = new AgentRuntimeLog(manager, "chat-test");
      const input = { query: "原始输入" };
      const details = { text: '正文 "引号"\n'.repeat(500) };
      const expected = structuredClone(details);
      log.begin_run("round", "prompt");
      log.record_tool_start(
        { id: "call", name: "fixture_tool", arguments: input },
        Date.parse("2026-09-13T00:00:01.875Z"),
      );
      input.query = "突变";
      vi.setSystemTime("2026-09-13T00:00:02.000Z");
      const res = agent_tool_result(details);
      log.record_tool_result(
        REC,
        tool_msg("call", { content: res.output, details, durationMs: 125 }),
      );
      details.text = "突变";
      log.finish_run("success");
      log.flush();

      const date = manager.files.list_dates()[0]!;
      const records = fs
        .readFileSync(path.join(dir.path, `app.${date}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(records[1].content.input).toEqual({ query: "原始输入" });
      expect(records[2].content).toMatchObject({
        event: "tool_end",
        duration_ms: 125,
        output: { kind: "json", value: expected },
      });
      const entry = (await manager.files.read_page({ date, direction: "latest" })).entries[2]!;
      expect((await manager.files.read_detail(entry.id, entry.revision))?.content).toEqual(
        records[2].content,
      );
      expect(console_writer).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
    }
  });

  it("覆盖停止流式正文、图片脱敏、耗时与诊断过滤，以及工具取消与未提交诊断隔离", () => {
    const append = vi.fn<(p: LogAppendPayload) => void>();
    const log = new AgentRuntimeLog({ append }, "chat-test");
    log.begin_run("round", "prompt");
    log.handle_event({
      type: "message_start",
      message: {
        role: "user",
        timestamp: Date.now(),
        content: [
          { type: "text", text: "看图" },
          { type: "image", data: "bin", mimeType: "image/webp" },
        ],
      },
    });
    const streaming = fauxAssistantMessage("");
    log.handle_event({ type: "message_start", message: streaming });
    streaming.content = [{ type: "text", text: "部分" }];
    log.handle_event({ type: "message_update", message: streaming });
    log.request_stop("user");
    log.record_tool_start({ id: "c1", name: "fixture_tool", arguments: {} }, Date.now());
    log.record_tool_diagnostic(REC.byTaskId, {
      toolCallId: "c1",
      toolName: "fixture_tool",
      stop_reason: "project_change",
    });
    log.record_tool_result(
      { ...REC, data: { diagnostics: [{ code: "aborted" }] } },
      tool_msg("c1", { isError: true }),
      "user",
    );
    const scope = { subagent_id: "4", persona: "rin" } as const;
    log.record_tool_start({ id: "c2", name: "fixture_tool", arguments: {} }, Date.now(), scope);
    const err = new Error("工具故障", { cause: new Error("原因") });
    log.record_tool_diagnostic(7, {
      scope,
      toolCallId: "c2",
      toolName: "fixture_tool",
      level: "error",
      error: err,
    });
    err.message = "突变";
    log.finish_run("stopped", { stop_reason: "user" });
    log.finish_tools();

    const done = fauxAssistantMessage("完成");
    const transformations = [
      { type: "reasoning", id: "rs_1", action: "removed", reason: "prefix_mismatch" },
    ];
    log.handle_event({ type: "message_start", message: done });
    done.durationMs = 321;
    done.diagnostics = [
      { type: "openai_input_transformations", timestamp: 1, details: { transformations } },
      { type: "provider_transport_failure", timestamp: 2, error: { message: "原文" } },
    ];
    log.handle_event({ type: "message_end", message: done });
    log.flush();

    const payloads = append.mock.calls.map(([p]) => p);
    const contents = payloads.map((p) => p.content as AgentLogContent);
    expect(contents.filter((r) => r.event === "message")).toMatchObject([
      {
        role: "user",
        parts: [
          { kind: "text", text: "看图" },
          { kind: "image", mime_type: "image/webp" },
        ],
      },
      { role: "assistant", status: "stopped", parts: [{ kind: "text", text: "部分" }] },
      {
        role: "assistant",
        duration_ms: 321,
        diagnostics: [
          { type: "openai_input_transformations", timestamp: 1, details: { transformations } },
          { type: "provider_transport_failure", timestamp: 2 },
        ],
      },
    ]);
    const tool_ends = contents.filter((r) => r.event === "tool_end");
    expect(tool_ends).toMatchObject([
      { tool_call_id: "c1", status: "stopped", stop_reason: "project_change" },
    ]);
    expect(tool_ends[0]).not.toHaveProperty("duration_ms");
    expect(
      payloads.filter((p) => (p.content as AgentLogContent).event === "tool_diagnostic"),
    ).toMatchObject([
      {
        level: "error",
        error: { message: "工具故障", cause_chain: [{ message: "原因" }] },
        content: { task_id: 7, ...scope },
      },
    ]);
  });
});
