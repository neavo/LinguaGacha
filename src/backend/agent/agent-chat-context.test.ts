import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  createRegistry,
  Harness,
  MemoryStorage,
  UserEntry,
  type EntryDraft,
} from "@earendil-works/pi-durable";
import { expect, it, onTestFinished } from "vitest";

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

async function create_chat() {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    context,
  );
  const conversation = await harness.root(context);
  onTestFinished(() => harness.close(context));
  return {
    append: async (entry: EntryDraft) =>
      (await conversation.commit((tx) => tx.appendEntry(conversation.id, entry), context)).id,
    read: async (active: Model<"openai-completions"> | null = model) =>
      read_agent_chat_context(await conversation.context(context), active),
  };
}

function response(input: number) {
  const result = { ...fauxAssistantMessage("已完成"), timestamp: 0 };
  result.usage = { ...result.usage, input, output: 10, totalTokens: input + 10 };
  return result;
}

it("空白沿用模型容量，编辑使旧用量失效但删除后来截断不作废较早前缀", async () => {
  const chat = await create_chat();
  expect(await chat.read(null)).toEqual({ tokens: null, compactable: false, limits: null });
  expect(await chat.read(model)).toEqual({
    tokens: null,
    compactable: false,
    limits: { context_window: model.contextWindow, max_output_tokens: model.maxTokens },
  });

  const input = await chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "旧输入".repeat(40_000), timestamp: 0 }],
  });
  await chat.append({ kind: AssistantEntry.kind, model: [response(100_000)] });
  expect((await chat.read()).tokens).toBe(100_010);

  await chat.append({ kind: "test.edit", edits: [{ target: input, action: "omit" }] });
  expect((await chat.read()).tokens).toBeLessThan(1_000);

  await chat.append({ kind: AssistantEntry.kind, model: [response(50_000)] });
  const truncated = await chat.append({
    kind: AssistantEntry.kind,
    model: [{ ...response(60_000), stopReason: "length" }],
  });
  await chat.append({ kind: "test.edit", edits: [{ target: truncated, action: "omit" }] });
  expect((await chat.read()).tokens).toBe(50_010);
});

it("摘要与旧响应同时间戳时重新估算，新输入到来后允许再次压缩", async () => {
  const chat = await create_chat();
  await chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "旧历史".repeat(40_000), timestamp: 0 }],
  });
  await chat.append({ kind: AssistantEntry.kind, model: [response(100_000)] });
  const kept = await chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "x".repeat(160_000), timestamp: 0 }],
  });
  await chat.append({ kind: AssistantEntry.kind, model: [response(120_000)] });
  await chat.append({
    kind: CompactionEntry.kind,
    head: kept,
    model: [{ role: "user", content: "历史摘要", timestamp: 0 }],
    data: { reason: "manual" },
  });
  const snapshot = await chat.read();
  expect(snapshot.tokens).toBeGreaterThan(AGENT_KEEP_RECENT_TOKENS);
  expect(snapshot.tokens).toBeLessThan(120_000);
  expect(snapshot.compactable).toBe(false);
  await chat.append({
    kind: UserEntry.kind,
    model: [{ role: "user", content: "继续", timestamp: 1 }],
  });
  expect((await chat.read()).compactable).toBe(true);
});
