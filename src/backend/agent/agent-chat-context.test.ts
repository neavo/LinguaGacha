import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  UserEntry,
  type ConversationId,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { expect, it } from "vitest";

import { AGENT_KEEP_RECENT_TOKENS, read_agent_chat_context } from "./agent-chat-context";

const model: Model<"openai-completions"> = {
  id: "test",
  name: "test",
  api: "openai-completions",
  provider: "test",
  baseUrl: "http://localhost:0",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 288_000,
  maxTokens: 32_000,
};

/** 构造递增有序的纯内存 `EntryRecord` 序列，直接测试上下文推导纯函数。 */
function create_chat() {
  const records: EntryRecord[] = [];
  let next_id = 0;
  return {
    append: (entry: Omit<EntryRecord, "id" | "conversationId">): EntryId => {
      const id = ++next_id as EntryId;
      records.push({ ...entry, id, conversationId: 1 as ConversationId });
      return id;
    },
    read: (active: Model<"openai-completions"> | null = model) =>
      read_agent_chat_context(records, active),
  };
}

function response(input: number) {
  const result = { ...fauxAssistantMessage("已完成"), timestamp: 0 };
  result.usage = { ...result.usage, input, output: 10, totalTokens: input + 10 };
  return result;
}

it("空白沿用模型容量，编辑与排除终态按前缀影响更新估算且不作废较早前缀", () => {
  const chat = create_chat();
  expect(chat.read(null)).toEqual({ tokens: null, compactable: false, limits: null });
  expect(chat.read(model)).toEqual({
    tokens: null,
    compactable: false,
    limits: { context_window: model.contextWindow, max_output_tokens: model.maxTokens },
  });

  const input = chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "旧输入".repeat(40_000), timestamp: 0 }],
  });
  chat.append({ kind: AssistantEntry.kind, model: [response(100_000)] });
  expect(chat.read().tokens).toBe(100_010);

  // `replace` 编辑使后续旧用量失效并按替换后消息重算；排除终态不计入上下文也不覆盖已计量前缀。
  chat.append({
    kind: "test.edit",
    edits: [
      {
        target: input,
        action: "replace",
        messages: [{ role: "user", content: "短", timestamp: 0 }],
      },
    ],
  });
  expect(chat.read().tokens).toBeLessThan(1_000);

  chat.append({ kind: AssistantEntry.kind, model: [response(50_000)] });
  chat.append({
    kind: AssistantEntry.kind,
    model: [{ ...response(90_000), stopReason: "aborted" }],
  });
  expect(chat.read().tokens).toBe(50_010);

  const truncated = chat.append({
    kind: AssistantEntry.kind,
    model: [{ ...response(60_000), stopReason: "length" }],
  });
  chat.append({ kind: "test.edit", edits: [{ target: truncated, action: "omit" }] });
  expect(chat.read().tokens).toBe(50_010);
});

it("摘要与旧响应同时间戳时重新估算，新输入到来后允许再次压缩", () => {
  const chat = create_chat();
  chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "旧历史".repeat(40_000), timestamp: 0 }],
  });
  chat.append({ kind: AssistantEntry.kind, model: [response(100_000)] });
  const kept = chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "x".repeat(160_000), timestamp: 0 }],
  });
  chat.append({ kind: AssistantEntry.kind, model: [response(120_000)] });
  chat.append({
    kind: CompactionEntry.kind,
    head: kept,
    model: [{ role: "user", content: "历史摘要", timestamp: 0 }],
    data: { reason: "manual" },
  });
  const snapshot = chat.read();
  expect(snapshot.tokens).toBeGreaterThan(AGENT_KEEP_RECENT_TOKENS);
  expect(snapshot.tokens).toBeLessThan(120_000);
  expect(snapshot.compactable).toBe(false);
  chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "继续", timestamp: 1 }],
  });
  expect(chat.read().compactable).toBe(true);
});
