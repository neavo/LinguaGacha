import { addAbortListener } from "node:events";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  type Storage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { ProjectDatabase } from "../database/database-operations";
import type { LogAppendPayload } from "../../shared/log";
import type { AgentChatStorage } from "../database/agent-chat-storage";
import { AgentChat, type AgentSubmitOptions } from "./agent-chat";
import { AgentChatDoc } from "./agent-chat-data";
import { AgentRuntimeLog, type AgentLogContent } from "./agent-runtime-log";
import { define_agent_tool, agent_tool_result, AgentToolError } from "./tool-definition";
import { AgentChatView } from "./agent-chat-view";

/** 隔离远程流，事务、提交订阅与历史投影使用真实 Harness。 */
async function create_chat(
  onChange: () => void = () => {},
  options: {
    tools?: ToolRegistration[];
    storage?: Storage;
    systemPrompt?: () => string;
    chatId?: string;
  } = {},
) {
  // 预留窗口，避免 fake 缓存计量差异提前触发自动压缩。
  const provider = fauxProvider({ models: [{ id: "chat-model", contextWindow: 256_000 }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const append = vi.fn<(payload: LogAppendPayload) => void>();
  const log = new AgentRuntimeLog({ append }, "chat-test");
  const onModelEvent = vi.fn();
  const chat = await AgentChat.open({
    documentKey: options.chatId ?? "chat-test",
    storage: options.storage ?? new MemoryStorage(),
    cwd: process.cwd(),
    models,
    seed: [
      { role: "user", content: "种子输入" },
      { role: "assistant", content: "种子回答" },
    ],
    tools: options.tools ?? [],
    systemPrompt: options.systemPrompt ?? (() => "测试系统指令"),
    workspacePrompt: "<workspace_contract>测试工作区契约</workspace_contract>",
    skillsPrompt: () => "",
    continueText: () => "继续",
    log,
    onChange,
    onModelEvent,
  });
  onTestFinished(() => chat.close());
  await chat.configure(provider.getModel(), "off");
  return { chat, provider, append, onModelEvent };
}

it("两个工程的 Harness 并发，模型标识相同也各用自己的请求配置与历史", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = await create_chat(undefined, { chatId: "first" });
  const second = await create_chat(undefined, { chatId: "second" });
  first.provider.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("answer one");
    },
  ]);
  second.provider.setResponses([fauxAssistantMessage("answer two")]);
  const pending = talk(first.chat, "question one");
  try {
    await started.promise;
    await talk(second.chat, "question two");
    expect(second.chat.entries.filter((entry) => entry.kind === "user_message")).toMatchObject([
      { text: "question two" },
    ]);
  } finally {
    release.resolve();
    await pending;
    await Promise.all([first.chat.close(), second.chat.close()]);
  }
  expect(first.chat.entries.filter((entry) => entry.kind === "user_message")).toMatchObject([
    { text: "question one" },
  ]);
});

it.each(["text", "error", "image"] as const)(
  "真实 Harness 把工具 %s 输出交给下一次模型请求",
  async (kind) => {
    const picture = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
    const tool = define_agent_tool({
      name: "result_fixture",
      description: "输出契约",
      parameters: Type.Object({}),
      execute: async () => {
        if (kind === "error") throw new AgentToolError({ code: "fixture_failure" });
        const result = agent_tool_result({ value: "模型可见" });
        return {
          ...result,
          output: [...result.output, ...(kind === "image" ? [picture] : [])],
          details: { privateFact: "宿主事实" },
        };
      },
    });
    const { chat, provider } = await create_chat(() => {}, { tools: [tool] });
    const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
      respond,
    ]);
    await talk(chat, "调用");
    const result = respond.mock.calls[0]![0].messages.findLast(
      (message) => message.role === "toolResult",
    );
    expect(result).toMatchObject({
      isError: kind === "error",
      content: [
        {
          type: "text",
          text: JSON.stringify(
            kind === "error" ? { code: "fixture_failure" } : { value: "模型可见" },
          ),
        },
        ...(kind === "image" ? [picture] : []),
      ],
    });
    expect(JSON.stringify(result?.content)).not.toContain("宿主事实");
  },
);

it("工具等待投影刷新完成后执行，并能立即读取自己的公开条目", async () => {
  let entry_id: string | undefined;
  const execute = vi.fn<ToolRegistration["execute"]>(async (_params, api) => {
    entry_id = chat.view.tool_entry_id(api.callId);
    return agent_tool_result({});
  });
  const tool = define_agent_tool({
    name: "projection_fixture",
    description: "测试工具投影顺序",
    parameters: Type.Object({}),
    execute,
  });
  const { chat, provider } = await create_chat(() => {}, { tools: [tool] });
  const release = Promise.withResolvers<void>();
  let waiting = false;
  const flush = chat.flush.bind(chat);
  vi.spyOn(chat, "flush").mockImplementation(async () => {
    if (
      [...chat.view.records.values()].some((record) =>
        record.model?.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "toolCall"),
        ),
      )
    ) {
      waiting = true;
      await release.promise;
    }
    await flush();
  });
  provider.setResponses([
    fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("完成"),
  ]);
  const running = talk(chat, "调用工具");
  try {
    await vi.waitFor(() => expect(waiting).toBe(true));
    expect(execute).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await running;
  }
  expect(entry_id).toBeDefined();
  expect(chat.entries).toContainEqual(expect.objectContaining({ id: entry_id, kind: "tool_call" }));
});

it.each(["success", "stopped"] as const)(
  "串行工具按实际启动公开并记录日志（%s）",
  async (status) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tool = define_agent_tool({
      name: "sequential_fixture",
      description: "测试串行调用",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async (_params, api, context) => {
        if (api.callId === "first") {
          const signal = context.abortSignal!;
          using _listener = addAbortListener(signal, () => release.reject(signal.reason));
          started.resolve();
          await release.promise;
        }
        return agent_tool_result({});
      },
    });
    const { chat, provider, append } = await create_chat(undefined, { tools: [tool] });
    const tool_entries = () => chat.entries.filter((entry) => entry.kind === "tool_call");
    const tool_logs = () =>
      append.mock.calls
        .map(([payload]) => payload.content as AgentLogContent)
        .filter((record) => record.event === "tool_start" || record.event === "tool_end");
    provider.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(tool.name, {}, { id: "first" }),
          fauxToolCall(tool.name, {}, { id: "second" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("完成"),
    ]);
    const running = talk(chat, "依次调用");
    try {
      await Promise.race([started.promise, running]);
      expect(tool_entries()).toMatchObject([{ status: "running", endedAt: null }]);
      expect(tool_logs()).toMatchObject([
        {
          event: "tool_start",
          tool_call_id: "first",
          started_at: new Date(tool_entries()[0]!.createdAt).toISOString(),
        },
      ]);
      if (status === "stopped") {
        chat.execution!.stop_reason = "user";
        chat.execution!.controller.abort();
        await chat.stop();
      }
    } finally {
      release.resolve();
      await running;
    }

    const logs = tool_logs();
    const first_end = {
      event: "tool_end",
      tool_call_id: "first",
      status,
      duration_ms: expect.any(Number),
    };
    expect(logs).toMatchObject(
      status === "success"
        ? [
            { event: "tool_start", tool_call_id: "first" },
            first_end,
            { event: "tool_start", tool_call_id: "second" },
            { event: "tool_end", tool_call_id: "second", status },
          ]
        : [{ event: "tool_start", tool_call_id: "first" }, first_end],
    );
    const first_result = logs.find((record) => record.event === "tool_end")!;
    const ended_at = Date.parse(first_result.ended_at);
    expect(tool_entries()).toMatchObject([
      { status, endedAt: ended_at, createdAt: ended_at - first_result.duration_ms! },
      { status, endedAt: status === "success" ? expect.any(Number) : null },
    ]);
  },
);

it("异步投影失败保留错误并拒绝陈旧成功回执", async () => {
  const { chat } = await create_chat();
  const before = structuredClone(chat.entries);
  const fault = new Error("projection failed");
  const refresh = vi.spyOn(AgentChatView.prototype, "refresh").mockImplementationOnce(() => {
    throw fault;
  });
  await expect(
    chat.change((state) => {
      state.doing = "新状态";
    }),
  ).rejects.toThrow("projection failed");
  refresh.mockRestore();
  await chat.close();
  expect(chat.failure).toBe(fault);
  expect(chat.entries).toEqual(before);
  await expect(chat.flush()).rejects.toBe(fault);
});

it("SDK 扩展报告记录任务身份和原始异常", async () => {
  const { chat, provider, append } = await create_chat(undefined, {
    systemPrompt: () => {
      throw new Error("指令扩展异常");
    },
  });
  provider.setResponses([fauxAssistantMessage("完成")]);
  await talk(chat, "正文");
  const failure = append.mock.calls.find(([payload]) => {
    const content = payload.content as AgentLogContent;
    return content.event === "operation_end" && content.operation === "sdk";
  });
  expect(failure?.[0].error).toMatchObject({
    context: {
      kind: "extension_error",
      extension: "linguagacha",
      task: { id: expect.any(Number), kind: "pi.generation", conversationId: expect.any(Number) },
    },
    cause_chain: [{ message: "指令扩展异常" }],
  });
});

it("工具执行结束后等待 SDK 提交，日志不能提前结算", async () => {
  const storage = new MemoryStorage();
  const committing = Promise.withResolvers<void>(); // SDK 已进入工具回执提交。
  const release = Promise.withResolvers<void>(); // 观察提交前日志后放行存储。
  const tool = define_agent_tool({
    name: "fixture_tool",
    description: "测试提交边界",
    parameters: Type.Object({}),
    execute: async () => {
      throw new Error("工具原始异常");
    },
  });
  const { chat, provider, append } = await create_chat(() => {}, { tools: [tool], storage });
  const commit = storage.commit.bind(storage);
  const waiting = vi
    .spyOn(storage, "commit")
    .mockImplementation(async (batches, receive, context) => {
      if (
        batches
          .flat()
          .some((write) => write.type === "entry" && write.value.kind === "pi.tool-result")
      ) {
        committing.resolve();
        await release.promise;
      }
      return commit(batches, receive, context);
    });
  provider.setResponses([
    fauxAssistantMessage([fauxToolCall("fixture_tool", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("完成"),
  ]);
  chat.log.begin_run("round", "prompt");
  const running = talk(chat, "调用工具");
  try {
    await Promise.race([committing.promise, running]);
    chat.log.flush();
    expect(
      append.mock.calls.some(
        ([payload]) => (payload.content as AgentLogContent).event === "tool_end",
      ),
    ).toBe(false);
    release.resolve();
    await running;
    chat.log.finish_run("success");
    chat.log.flush();
    expect(
      append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => (payload.content as AgentLogContent).event === "tool_end"),
    ).toMatchObject([
      { level: "error", error: { message: "工具原始异常" }, content: { status: "error" } },
    ]);
  } finally {
    release.resolve();
    waiting.mockRestore();
    await running;
  }
});

it("种子进入模型历史，公开时间线从真实输入开始", async () => {
  const { chat, provider } = await create_chat();
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
  provider.setResponses([respond]);
  await talk(chat, "正文");
  const messages = respond.mock.calls[0]![0].messages.filter(
    (message) => message.role !== "system",
  );
  expect(messages).toMatchObject([
    { role: "user", content: "种子输入" },
    { role: "assistant", content: [{ type: "text", text: "种子回答" }] },
    { role: "user", content: [{ type: "text", text: "正文" }] },
  ]);
  expect(chat.entries).toMatchObject([
    { kind: "user_message", text: "正文" },
    { kind: "assistant_message", parts: [{ kind: "text", text: "完成" }] },
  ]);
});

it("排队输入与历史一并提交，受理失败时保留占用的草稿", async () => {
  const { chat, provider } = await create_chat();
  const message = { text: "排队输入" };
  const queued = await chat.change_queue((queue) => queue.begin_send(queue.enqueue(message).id));
  const before = chat.queue.read_snapshot(false);
  const execution = chat.begin_execution({ owner: "agent" });
  const submit = (change?: AgentSubmitOptions["change"]) =>
    chat.submit(message, { text: message.text, images: [] }, execution, "round", {
      queuedId: queued.id,
      change,
    });
  await expect(
    submit((state) => {
      expect(state.queue.items.length).toBe(0);
      throw new Error("提交失败");
    }),
  ).rejects.toThrow("提交失败");
  expect(chat.queue.read_snapshot(false)).toEqual(before);
  expect(chat.entries).toEqual([]);

  provider.setResponses([fauxAssistantMessage("回答")]);
  await chat.run(await submit(), execution);
  expect(chat.queue.has_items).toBe(false);
  expect(chat.entries.filter((entry) => entry.kind === "user_message")).toMatchObject([
    { text: message.text },
  ]);
});

it("供应商身份在修订后改变，同一分支的生成和压缩共用身份", async () => {
  const { chat, provider, append, onModelEvent } = await create_chat();
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
  provider.setResponses([respond, respond, respond]);
  // 两轮历史超过近期保留预算，使手动压缩实际请求模型。
  const history = "history ".repeat(16_000);
  await talk(chat, history);
  await chat.revise_assistant(chat.entries.at(-1)!, "修订回答");
  const execution = await talk(chat, history);
  onModelEvent.mockClear();
  append.mockClear();
  const before_compaction = chat.read_history_boundary();
  expect(await chat.compact("manual", execution)).toEqual({ status: "success" });
  expect(chat.read_history_boundary()).not.toBe(before_compaction);
  expect(onModelEvent).not.toHaveBeenCalled();
  expect(
    append.mock.calls.map(([payload]) => (payload.content as AgentLogContent).event),
  ).not.toContain("message");
  expect(respond).toHaveBeenCalledTimes(3);
  const ids = respond.mock.calls.map(([, options]) => options?.sessionId);
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[0]).not.toBe("chat-test");
  expect(ids[1]).not.toBe(ids[0]);
  expect(ids[2]).toBe(ids[1]);
});

it("同一轮次取得工具进展后可以再次截断恢复", async () => {
  const tool = define_agent_tool({
    name: "progress_fixture",
    description: "提供正常进展",
    parameters: Type.Object({}),
    execute: async () => agent_tool_result({ text: "新的工具资料 ".repeat(32_000) }),
  });
  const { chat, provider } = await create_chat(() => {}, { tools: [tool] });
  const history = "history ".repeat(16_000);
  provider.setResponses([fauxAssistantMessage("历史一"), fauxAssistantMessage("历史二")]);
  await talk(chat, history);
  await talk(chat, history);
  const before_omit = chat.read_history_boundary();
  provider.setResponses([
    fauxAssistantMessage("截断一", { stopReason: "length" }),
    () => {
      expect(chat.read_history_boundary()).not.toBe(before_omit); // 摘要尚未提交，截断条目的 omit 已生效。
      return fauxAssistantMessage("摘要一");
    },
    fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("截断二", { stopReason: "length" }),
    fauxAssistantMessage("摘要二"),
    fauxAssistantMessage("恢复完成"),
  ]);
  await talk(chat, "恢复任务");
  expect(chat.entries.filter((entry) => entry.kind === "context_compaction")).toMatchObject([
    { status: "success" },
    { status: "success" },
  ]);
  expect(chat.entries.at(-1)).toMatchObject({
    kind: "assistant_message",
    parts: [{ text: "恢复完成" }],
  });
});

it("SDK 溢出压缩消耗恢复额度，摘要成功后连续截断仍结束本轮", async () => {
  const { chat, provider } = await create_chat();
  const history = "history ".repeat(16_000);
  provider.setResponses([fauxAssistantMessage("历史一"), fauxAssistantMessage("历史二")]);
  await talk(chat, history);
  await talk(chat, history);
  provider.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "context_length_exceeded" }),
    fauxAssistantMessage("摘要"),
    fauxAssistantMessage("再次截断", { stopReason: "length" }),
  ]);
  await expect(talk(chat, "连续失败")).rejects.toThrow("one compact-and-retry attempt");
  expect(chat.entries.filter((entry) => entry.kind === "context_compaction")).toMatchObject([
    { status: "success" },
  ]);
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 用真实工程文件验证关闭后重开，避免内存存储掩盖持久化问题。 */
async function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-chat-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  return { database, file };
}
/** 以无模型配置打开历史，模型只在新指令前注册。 */
async function open(store: AgentChatStorage, tools: ToolRegistration[] = []) {
  const provider = fauxProvider({ models: [{ id: "chat-model", contextWindow: 256_000 }] });
  const models = createModels();
  const append = vi.fn();
  const { id, data } = (await store.read())!;
  const chat = await AgentChat.open({
    documentKey: data.documentKey ?? id,
    storage: await store.open_storage(),
    readBatch: (callback) => store.read_batch(callback),
    cwd: process.cwd(),
    models,
    seed: [],
    tools,
    systemPrompt: () => "",
    workspacePrompt: "",
    skillsPrompt: () => "",
    continueText: () => "继续",
    log: new AgentRuntimeLog({ append }, "chat-test"),
    onChange: vi.fn(),
    onModelEvent: vi.fn(),
  });
  return {
    chat,
    provider,
    models,
    append,
    close: () => chat.close(),
  };
}
/** 经产品轮次入口提交并结算，供内存与磁盘场景共用。 */
async function talk(chat: AgentChat, text: string) {
  const execution = chat.begin_execution({ owner: "agent" });
  execution.phase = "running";
  const input = await chat.submit({ text }, { text, images: [] }, execution, "round");
  await chat.run(input, execution);
  await chat.finish_round(
    execution,
    execution.controller.signal.aborted ? "stopped" : "success",
    null,
  );
  chat.execution = null;
  return execution;
}

it("既有身份重开恢复历史，无模型时可修订助手，后续请求采用修订内容", async () => {
  const { database, file } = await project();
  let store = database.open_agent_store(file);
  await store.create("-t75szF5");
  const first = await open(store);
  first.models.setProvider(first.provider.provider);
  await first.chat.configure(first.provider.getModel(), "off");
  first.provider.setResponses([fauxAssistantMessage("原回答")]);
  await talk(first.chat, "问题");
  const assistant = first.chat.entries.find((entry) => entry.kind === "assistant_message")!;
  await first.chat.revise_assistant(assistant, "修订回答");
  await first.chat.change_queue((queue) => queue.enqueue({ text: "待发送" }));
  const expected = structuredClone(first.chat.entries);
  const usage = structuredClone(first.chat.usage);
  await first.close();
  await store.close();
  store = database.open_agent_store(file);
  const restored = await open(store);
  expect(restored.chat.entries).toEqual(expected);
  expect(restored.chat.usage).toEqual(usage);
  expect(restored.chat.queue.read_snapshot(false)).toMatchObject({
    paused: true,
    items: [{ text: "待发送", status: "queued" }],
  });
  expect(restored.provider.state.callCount).toBe(0);
  await restored.chat.revise_assistant(restored.chat.entries.at(-1)!, "离线修订");
  expect(restored.chat.usage).toEqual(usage);
  restored.models.setProvider(restored.provider.provider);
  await restored.chat.configure(restored.provider.getModel(), "off");
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("继续回答"));
  restored.provider.setResponses([respond]);
  await talk(restored.chat, "继续");
  expect(restored.chat.entries).toContainEqual(
    expect.objectContaining({ kind: "user_message", text: "继续" }),
  );
  expect(respond.mock.calls[0]![0].messages).toContainEqual(
    expect.objectContaining({
      role: "assistant",
      content: [{ type: "text", text: "离线修订" }],
      api: first.provider.getModel().api,
      provider: first.provider.getModel().provider,
      model: first.provider.getModel().id,
      usage: expect.objectContaining({ totalTokens: 0 }),
    }),
  );
  await restored.close();
  await store.close();
  await database.close();
});

it("供应商身份随 SQLite 重开和模型重新配置保留", async () => {
  const { database, file } = await project();
  const store = database.open_agent_store(file);
  await store.create("identity-chat");
  const first = await open(store);
  first.models.setProvider(first.provider.provider);
  await first.chat.configure(first.provider.getModel(), "off");
  const before = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("第一次"));
  first.provider.setResponses([before]);
  await talk(first.chat, "开始");
  await first.close();
  await store.close();
  const reopenedStore = database.open_agent_store(file);
  const restored = await open(reopenedStore);
  try {
    restored.models.setProvider(restored.provider.provider);
    await restored.chat.configure(restored.provider.getModel(), "off");
    const after = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("继续"));
    restored.provider.setResponses([after]);
    await talk(restored.chat, "重开后继续");
    expect(restored.chat.read_history_boundary()).not.toBe(first.chat.read_history_boundary());
    expect(after.mock.calls[0]![1]?.sessionId).toBe(before.mock.calls[0]![1]?.sessionId);
    expect(after.mock.calls[0]![1]?.sessionId).toEqual(expect.any(String));
  } finally {
    await restored.close();
    await reopenedStore.close();
    await database.close();
  }
});

it("重开多分支历史保留累计用量和压缩状态，关闭冲刷待写日志", async () => {
  const { database, file } = await project();
  const store = database.open_agent_store(file);
  await store.create("compaction-chat");
  const first = await open(store);
  let restored: Awaited<ReturnType<typeof open>> | undefined;
  try {
    first.models.setProvider(first.provider.provider);
    await first.chat.configure(first.provider.getModel(), "off");
    first.provider.setResponses([
      fauxAssistantMessage("回答一"),
      fauxAssistantMessage("回答二"),
      fauxAssistantMessage("摘要"),
      fauxAssistantMessage("旧分支回答"),
      fauxAssistantMessage("活动分支回答"),
    ]);
    const history = "history ".repeat(16_000);
    await talk(first.chat, history);
    const execution = await talk(first.chat, history);
    const before_compaction = Date.now();
    await first.chat.compact("manual", execution);
    const previous = await talk(first.chat, "旧分支问题");
    await first.chat.fork_round(previous.roundId!);
    await talk(first.chat, "活动分支问题");
    const entries = first.chat.entries;
    const usage = first.chat.usage;
    const compacted = entries.find((entry) => entry.kind === "context_compaction");
    expect(compacted).toMatchObject({ status: "success" });
    expect(compacted!.createdAt).toBeGreaterThanOrEqual(before_compaction);
    first.chat.log.begin_run("closing-round", "prompt");
    await first.close();
    expect(first.append).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ event: "run_start", round_id: "closing-round" }),
      }),
    );
    const open_harness = Harness.open;
    using opened = vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
      const harness = await open_harness(...args);
      vi.spyOn(harness, "commit");
      return harness;
    });
    restored = await open(store);
    expect((await opened.mock.results[0]!.value).commit).not.toHaveBeenCalled();
    expect(restored.chat.entries).toEqual(entries);
    expect(restored.chat.usage).toEqual(usage);
  } finally {
    await restored?.chat.close();
    await first.close();
    await store.close();
    await database.close();
  }
});

it("停止发生在压缩起点提交前时撤销写入", async () => {
  using opened = vi.spyOn(Harness, "open");
  const { chat, provider, append } = await create_chat();
  const sdk: Harness = await opened.mock.results[0]!.value;
  provider.setResponses([
    fauxAssistantMessage("第一答"),
    fauxAssistantMessage("第二答"),
    fauxAssistantMessage("摘要"),
  ]);
  const history = "history ".repeat(16_000);
  await talk(chat, history);
  const execution = await talk(chat, history);
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const commit = sdk.commit.bind(sdk);
  // 暂停起点提交，等真实停止信号到达后再让 SDK 决定是否写入。
  using _pending = vi
    .spyOn(sdk, "commit")
    .mockImplementationOnce(async (change, context, options) => {
      started.resolve(context.abortSignal);
      await release.promise;
      return commit(change, context, options);
    });
  const compacted = chat.compact("manual", execution);
  try {
    const signal = await started.promise;
    expect(signal).toBeDefined();
    const aborted = Promise.withResolvers<void>();
    using _listener = addAbortListener(signal!, () => aborted.resolve());
    const stopping = chat.stop();
    await aborted.promise;
    release.resolve();
    await stopping;
    expect(await compacted).toEqual({ status: "stopped" });
    expect(chat.state.compactionStartedAt).toEqual({});
    expect(provider.state.callCount).toBe(2);
    expect(append).not.toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          event: "operation_end",
          operation: "sdk",
          status: "error",
        }),
      }),
    );
  } finally {
    release.resolve();
    await compacted;
  }
});

it("遗留工具任务只执行 SDK 取消收尾，恢复后保留公开工具条目且不重跑", async () => {
  const { database, file } = await project();
  const store = database.open_agent_store(file);
  await store.create("session1");
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  provider.setResponses([
    fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
  ]);
  const started = Promise.withResolvers<void>();
  const execute = vi.fn(async (_params, _api, context) => {
    started.resolve();
    await new Promise<void>((_resolve, reject) =>
      context.abortSignal.addEventListener("abort", () => reject(new Error("closed")), {
        once: true,
      }),
    );
    return { output: [] };
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test",
      tools: [
        defineTool({
          name: "hold",
          description: "测试等待",
          parameters: Type.Object({}),
          replay: "unsafe",
          execute,
        }),
      ],
    }),
  );
  const harness = await Harness.open(
    await store.open_storage(),
    { models, registry },
    BACKGROUND_CONTEXT,
  );
  const conversation = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: provider.getModel().provider, modelId: provider.getModel().id } },
    init: async (tx, id) => {
      const state = await tx.doc(AgentChatDoc, "session1", null);
      state.activeConversationId = id;
      state.seeded = true;
      state.queue = {
        paused: true,
        items: [
          {
            id: "attachment-only",
            text: "",
            attachments: [{ kind: "file" }],
            status: "queued",
            createdAt: 1,
          },
          {
            id: "with-text",
            text: "仍可发送",
            attachments: [{ kind: "file" }],
            status: "queued",
            createdAt: 2,
          },
        ],
      };
      state.commands.unsubmitted = {
        kind: "send",
        request: {},
        status: "pending",
      };
      const start = await tx.appendEntry(id, { kind: "test.start" });
      state.inputs.request = {
        roundId: "round",
        message: { text: "执行工具" },
        delivery: "round",
      };
      state.rounds.round = {
        checkpoint: start.id,
        status: "running",
        endedAt: null,
        averageTokensPerSecond: null,
      };
    },
  });
  await conversation.submit(
    { type: "input", content: "执行工具", requestId: "request" },
    BACKGROUND_CONTEXT,
  );
  await started.promise;
  // Harness.close 停止进程内调用但保留任务检查点，模拟进程退出留下的持久化状态。
  await harness.close(BACKGROUND_CONTEXT);
  const restored = await open(store);
  expect(execute).toHaveBeenCalledOnce();
  expect(restored.append.mock.calls.some(([payload]) => payload.content.event === "tool_end")).toBe(
    false,
  );
  expect(restored.chat.state.commands.unsubmitted?.status).toBe("cancelled");
  expect(restored.chat.queue.read_snapshot(true)).toEqual({
    paused: true,
    canSendNow: true,
    items: [{ id: "with-text", text: "仍可发送", status: "queued", createdAt: 2 }],
  });
  expect(restored.provider.state.callCount).toBe(0);
  expect(restored.chat.entries).toContainEqual(
    expect.objectContaining({ kind: "tool_call", status: "stopped", output: expect.any(Array) }),
  );
  expect(restored.chat.entries).toContainEqual(
    expect.objectContaining({ kind: "user_message", status: "stopped" }),
  );
  const old = structuredClone(restored.chat.entries);
  restored.models.setProvider(restored.provider.provider);
  await restored.chat.configure(restored.provider.getModel(), "off");
  restored.provider.setResponses([fauxAssistantMessage("新格式回答")]);
  await talk(restored.chat, "新格式问题");
  expect(Object.keys(restored.chat.state.inputs)).toEqual(["request"]);
  const newRound = restored.chat.entries.findLast((entry) => entry.kind === "user_message")!;
  await restored.chat.fork_round(newRound.id);
  await restored.chat.revise_assistant(restored.chat.entries.at(-1)!, "混合历史修订");
  const mixed = structuredClone(restored.chat.entries);
  expect(mixed.slice(0, old.length)).toEqual(old);
  await restored.close();
  const reopened = await open(store);
  expect(reopened.chat.entries).toEqual(mixed);
  expect(Object.keys(reopened.chat.state.inputs)).toEqual(["request"]);
  expect(reopened.provider.state.callCount).toBe(0);
  await reopened.close();
  await store.close();
  await database.close();
});

it("完整轮次分叉保留前缀，清空后续意图并拒绝旧分支目标", async () => {
  const { chat, provider } = await create_chat();
  provider.setResponses([fauxAssistantMessage("第一答"), fauxAssistantMessage("第二答")]);
  await talk(chat, "第一问");
  const prefix = structuredClone(chat.entries);
  await talk(chat, "第二问");
  const later = chat.entries.find(
    (entry) => entry.kind === "user_message" && entry.text === "第二问",
  )!;
  const usage = structuredClone(chat.usage);
  await chat.change((state) => {
    state.doing = "旧任务";
  });
  await chat.change_queue((queue) => queue.enqueue({ text: "旧队列" }));
  await chat.fork_round(prefix[0]!.id);
  expect(chat.entries).toEqual(prefix);
  expect(chat.state.doing).toBeNull();
  expect(chat.queue.read_snapshot(false).items).toEqual([]);
  expect(chat.usage).toEqual(usage);
  await expect(chat.fork_round(later.id)).rejects.toThrow();
});

it("压缩后修订早期输入在受理时切换历史与旧意图，并采用本次模型配置", async () => {
  const { chat, provider } = await create_chat();
  provider.setResponses([fauxAssistantMessage("原答")]);
  await talk(chat, "原问");
  provider.setResponses([
    fauxAssistantMessage("待移除回答一"),
    fauxAssistantMessage("待移除回答二"),
    fauxAssistantMessage("待移除摘要"),
  ]);
  await talk(chat, "历史内容 ".repeat(16_000));
  const previous = await talk(chat, "后续内容 ".repeat(16_000));
  expect(await chat.compact("manual", previous)).toEqual({ status: "success" });
  const before = structuredClone(chat.entries);
  const active = chat.state.activeConversationId;
  await chat.change((state) => {
    state.commands.revision = {
      kind: "revise",
      request: {},
      status: "pending",
    };
    state.doing = "旧任务";
  });
  await chat.change_queue((queue) => queue.enqueue({ text: "旧队列" }));
  const replacement = fauxProvider({
    models: [{ id: "replacement", reasoning: true, contextWindow: 256_000 }],
  });
  chat.models.setProvider(replacement.provider);
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("新答"));
  replacement.setResponses([respond]);
  const conversation = await chat.fork_user_revision(before[0]!, replacement.getModel(), "high");
  expect(chat.state.activeConversationId).toBe(active);
  expect(chat.entries).toEqual(before);
  expect(chat.state.doing).toBe("旧任务");
  const execution = chat.begin_execution({ owner: "agent" }, "revision");
  execution.phase = "running";
  const accepted = await chat.submit(
    { text: "新问" },
    { text: "新问", images: [] },
    execution,
    "round",
    { conversation },
  );
  expect(chat.state.commands.revision!.status).toBe("accepted");
  expect(chat.state.activeConversationId).not.toBe(active);
  expect(chat.state.doing).toBeNull();
  expect(chat.queue.read_snapshot(false).items).toEqual([]);
  await chat.run(accepted, execution);
  await chat.finish_round(execution, "success", null);
  chat.execution = null;
  expect(respond).toHaveBeenCalledOnce();
  expect(respond.mock.calls[0]![1]?.reasoning).toBe("high");
  expect(respond.mock.calls[0]![3].id).toBe("replacement");
  const context = JSON.stringify(respond.mock.calls[0]![0].messages);
  expect(context).toContain("新问");
  expect(context).not.toContain("原问");
  expect(context).not.toContain("待移除");
  expect(context).not.toContain("历史内容");
  expect(context).not.toContain("后续内容");
  expect(chat.entries).toMatchObject([{ text: "新问" }, { parts: [{ text: "新答" }] }]);
});

it.each(["rollback", "accepted"] as const)(
  "SQLite 重开只激活已受理修订的分支：%s",
  async (mode) => {
    const admitted = mode !== "rollback";
    const { database, file } = await project();
    let store = database.open_agent_store(file);
    await store.create("revision-recovery");
    const first = await open(store);
    first.models.setProvider(first.provider.provider);
    await first.chat.configure(first.provider.getModel(), "off");
    first.provider.setResponses([fauxAssistantMessage("原答"), fauxAssistantMessage("新答")]);
    await talk(first.chat, "原问");
    const original = first.chat.entries;
    await first.chat.change((state) => {
      state.commands.revision = {
        kind: "revise",
        request: {},
        status: "pending",
      };
      state.doing = "旧任务";
    });
    await first.chat.change_queue((queue) => queue.enqueue({ text: "旧队列" }));
    const conversation = await first.chat.fork_user_revision(
      original[0]!,
      first.provider.getModel(),
      "off",
    );
    const execution = first.chat.begin_execution({ owner: "agent" }, "revision");
    const input = first.chat.submit(
      { text: "新问" },
      { text: "新问", images: [] },
      execution,
      "round",
      {
        conversation,
        change: () => {
          if (!admitted) throw new Error("受理事务回滚");
        },
      },
    );
    if (admitted) await input;
    else {
      await expect(input).rejects.toThrow("受理事务回滚");
      expect(first.provider.state.callCount).toBe(1);
    }
    await first.close();
    await store.close();
    store = database.open_agent_store(file);
    const restored = await open(store);
    try {
      expect(restored.chat.state.commands.revision!.status).toBe(
        admitted ? "accepted" : "cancelled",
      );
      expect(restored.chat.entries[0]).toMatchObject({ text: admitted ? "新问" : "原问" });
      expect(restored.chat.state.doing).toBe(admitted ? null : "旧任务");
      expect(restored.chat.queue.read_snapshot(false).items.map((item) => item.text)).toEqual(
        admitted ? [] : ["旧队列"],
      );
      expect(restored.provider.state.callCount).toBe(0);
    } finally {
      await restored.close();
      await store.close();
      await database.close();
    }
  },
);

it("正常响应采用互斥的缓存与输入用量，超过保留预算后可手动压缩", async () => {
  const { chat, provider } = await create_chat();
  provider.setResponses([
    fauxAssistantMessage("第一答"),
    fauxAssistantMessage("第二答"),
    fauxAssistantMessage("摘要"),
  ]);
  await talk(chat, "x".repeat(20_000));
  expect(chat.context.compactable).toBe(false);
  const execution = await talk(chat, "x".repeat(148_000));
  expect(chat.context.compactable).toBe(true);
  expect(await chat.compact("manual", execution)).toEqual({ status: "success" });
  expect(chat.entries.at(-1)).toMatchObject({ kind: "context_compaction", status: "success" });
});

it("无切点的压缩返回 skipped，公开时间线不产生压缩块", async () => {
  let observed: AgentChat | undefined;
  const visible: boolean[] = [];
  const { chat, provider } = await create_chat(() => {
    if (observed !== undefined)
      visible.push(observed.entries.some((entry) => entry.kind === "context_compaction"));
  });
  observed = chat;
  provider.setResponses([fauxAssistantMessage("回答")]);
  const execution = await talk(chat, "短历史");
  expect(await chat.compact("manual", execution)).toEqual({ status: "skipped" });
  expect(chat.entries.some((entry) => entry.kind === "context_compaction")).toBe(false);
  expect(visible.length).toBeGreaterThan(0);
  expect(visible).not.toContain(true);
});

it("工具图片经真实存储关闭重开后仍可读取", async () => {
  const { database, file } = await project();
  let store = database.open_agent_store(file);
  await store.create("tool-images");
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: Buffer.from("png-bytes").toString("base64"),
  };
  const tool = define_agent_tool({
    name: "render_preview",
    description: "返回测试图片",
    parameters: Type.Object({}),
    execute: async () => ({ output: [image], details: {} }),
  });
  let current = await open(store, [tool]);
  try {
    current.models.setProvider(current.provider.provider);
    await current.chat.configure(current.provider.getModel(), "off");
    current.provider.setResponses([
      fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("完成"),
    ]);
    await talk(current.chat, "渲染图片");
    const entry = current.chat.entries.find((candidate) => candidate.kind === "tool_call")!;
    await current.close();
    await store.close();

    store = database.open_agent_store(file);
    current = await open(store);
    expect(current.chat.entries).toContainEqual(
      expect.objectContaining({ id: entry.id, kind: "tool_call", imageCount: 1 }),
    );
    expect(current.chat.view.read_tool_image(entry.id, 0)).toEqual(image);
  } finally {
    await current.close();
    await store.close();
    await database.close();
  }
});
