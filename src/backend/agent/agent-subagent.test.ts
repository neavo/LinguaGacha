import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { AGENT_SUBAGENT_PERSONA_IDS } from "../../shared/agent-subagent";
import {
  AGENT_SUBAGENT_END_ENTRY_KIND,
  AgentSubagentView,
  pick_subagent_personas,
  truncate_utf8_text,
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
