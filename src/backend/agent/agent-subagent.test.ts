import { expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_PERSONA_IDS } from "../../shared/agent-subagent";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  AGENT_SUBAGENT_BATCH_RESULT_MAX_BYTES,
  AGENT_SUBAGENT_END_ENTRY_KIND,
  AgentSubagentView,
  bound_subagent_batch_results,
  pick_subagent_personas,
  truncate_utf8_text,
  type AgentSubagentToolResult,
} from "./agent-subagent";

it("任务多于角色时只分配可用角色且不重复", () => {
  const picked = pick_subagent_personas(AGENT_SUBAGENT_PERSONA_IDS.length + 1);
  expect(new Set(picked)).toEqual(new Set(AGENT_SUBAGENT_PERSONA_IDS));
});

it("超长回执保留字节额度内的完整字符，刚好装下时不标记截断", () => {
  const text = "中🎉";
  expect(truncate_utf8_text(text, 6)).toEqual({ text: "中", truncated: true });
  expect(truncate_utf8_text(text, 7)).toEqual({ text, truncated: false });
});

it("缺少有效终态时按最后一条模型消息恢复停止时间", () => {
  const conversationId = 2 as ConversationId;
  const view = new AgentSubagentView(conversationId, {
    persona: "yuzu",
    workDir: "work/subagents/yuzu-1",
    toolCallId: "call-1",
    batchIndex: 0,
    assistantEntryId: 2 as EntryId,
    prompt: "核对术语",
    createdAt: 1000,
    model: null,
  });
  view.load_records([
    {
      id: 10 as EntryId,
      conversationId,
      kind: "pi.assistant",
      model: [fauxAssistantMessage("中断前的输出", { timestamp: 3500 })],
    },
    {
      id: 11 as EntryId,
      conversationId,
      kind: AGENT_SUBAGENT_END_ENTRY_KIND,
      data: { status: "running", endedAt: 4000, averageTokensPerSecond: null },
    },
  ]);
  expect(view.entries[0]).toMatchObject({
    status: "stopped",
    endedAt: 3500,
    averageTokensPerSecond: null,
  });
});

it("整批回执未超限原样返回，超限时保留短汇报、补写未落盘全文且不覆盖已落盘 result.md", async () => {
  const short_batch: AgentSubagentToolResult[] = [
    { status: "completed", agent: "rin", work_dir: "work/subagents/rin-1", result: "短结论" },
    { status: "completed", agent: "yuzu", work_dir: "work/subagents/yuzu-1", result: "另一结论" },
  ];
  const unused_write = vi.fn(async () => undefined);
  await expect(
    bound_subagent_batch_results(short_batch, { writeResultFile: unused_write }),
  ).resolves.toEqual(short_batch);
  expect(unused_write).not.toHaveBeenCalled();

  const already_saved_preview = "预".repeat(4500);
  const long_with_escapes = '行"中🎉\n'.repeat(1800);
  const long_write_fail = "报".repeat(4500);
  const batch: AgentSubagentToolResult[] = [
    { status: "completed", agent: "rin", work_dir: "work/subagents/rin-1", result: "极短汇报" },
    {
      status: "completed",
      agent: "yuzu",
      work_dir: "work/subagents/yuzu-1",
      result: already_saved_preview,
      result_file: "work/subagents/yuzu-1/result.md",
      truncated: true,
    },
    {
      status: "completed",
      agent: "ruri",
      work_dir: "work/subagents/ruri-1",
      result: long_with_escapes,
    },
    {
      status: "completed",
      agent: "serena",
      work_dir: "work/subagents/serena-1",
      result: long_write_fail,
    },
  ];
  const written = new Map<string, string>();
  const write_errors: string[] = [];
  const bounded = await bound_subagent_batch_results(batch, {
    writeResultFile: async (relative_path, content) => {
      if (relative_path === "work/subagents/serena-1/result.md") throw new Error("disk full");
      written.set(relative_path, content);
    },
    onWriteError: (relative_path) => {
      write_errors.push(relative_path);
    },
  });

  expect(Buffer.byteLength(JsonTool.stringifyStrict({ results: bounded }))).toBeLessThanOrEqual(
    AGENT_SUBAGENT_BATCH_RESULT_MAX_BYTES,
  );
  // 短汇报完整保留且不触发截断或写盘。
  expect(bounded[0]).toEqual(batch[0]);
  // 单只结算已落盘的条目绝不覆写磁盘全文，仅收窄内联预览。
  expect(written.has("work/subagents/yuzu-1/result.md")).toBe(false);
  expect(bounded[1]).toMatchObject({
    result_file: "work/subagents/yuzu-1/result.md",
    truncated: true,
  });
  expect(bounded[1]!.result.length).toBeLessThan(already_saved_preview.length);
  // 尚未落盘的超额条目先写入完整原文，再收窄内联预览。
  expect(written.get("work/subagents/ruri-1/result.md")).toBe(long_with_escapes);
  expect(bounded[2]).toMatchObject({
    result_file: "work/subagents/ruri-1/result.md",
    truncated: true,
  });
  expect(bounded[2]!.result.includes("\uFFFD")).toBe(false);
  // 写盘失败时记录告警、不虚报 result_file，且仍保持内联有界。
  expect(write_errors).toEqual(["work/subagents/serena-1/result.md"]);
  expect(bounded[3]!.truncated).toBe(true);
  expect(bounded[3]).not.toHaveProperty("result_file");
  expect(bounded[3]!.result.length).toBeLessThan(long_write_fail.length);
});
