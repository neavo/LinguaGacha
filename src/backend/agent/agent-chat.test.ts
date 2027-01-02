import { addAbortListener } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type FauxResponseFactory,
  type ImageContent,
  type Message,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type Storage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";

import { NO_MODEL_REQUIRED } from "../../domain/model";
import type { LogAppendPayload } from "../../shared/log";
import type { AgentChatStorage } from "../database/agent-chat-storage";
import { ProjectDatabase } from "../database/database-operations";
import { AgentChat, type AgentSubmitOptions } from "./agent-chat";
import { AGENT_SUBAGENT_RESULT_MAX_BYTES, type AgentSubagentToolResult } from "./agent-subagent";
import { create_agent_subagent_tool } from "./tools/subagent";
import { AgentChatDoc } from "./agent-chat-data";
import { AgentChatView } from "./agent-chat-view";
import { AgentRuntimeLog, type AgentLogContent } from "./agent-runtime-log";
import { agent_tool_result, AgentToolError, define_agent_tool } from "./tool-definition";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 默认用内存存储和模拟供应商驱动真实会话，可注入待恢复的存储。 */
async function create_chat(
  onChange: () => void = () => {},
  options: {
    tools?: ToolRegistration[];
    storage?: Storage;
    systemPrompt?: () => string;
    skillsPrompt?: () => string;
    personalityPrompt?: () => string;
    instructionPrompt?: () => string;
    chatId?: string;
  } = {},
) {
  const provider = fauxProvider({ models: [{ id: "chat-model", contextWindow: 256_000 }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const append = vi.fn<(payload: LogAppendPayload) => void>();
  const onModelEvent = vi.fn();
  const onCloseProviderSession = vi.fn(async (_id: string) => {});
  const prepare_content = vi.fn();
  const chat = await AgentChat.open({
    documentKey: options.chatId ?? "chat-test",
    storage: options.storage ?? new MemoryStorage(),
    cwd: process.cwd(),
    models,
    tools: options.tools ?? [],
    commonTools: [],
    subagentTools: [],
    subagentPrompt: "subagent-fixture",
    systemPrompt: options.systemPrompt ?? (() => "测试系统指令"),
    workspacePrompt: "<workspace_contract>测试工作区契约</workspace_contract>",
    searchPrompt: () => "",
    skillsPrompt: options.skillsPrompt ?? (() => ""),
    ...(options.personalityPrompt ? { personalityPrompt: options.personalityPrompt } : {}),
    ...(options.instructionPrompt ? { instructionPrompt: options.instructionPrompt } : {}),
    continueText: () => "继续",
    log: new AgentRuntimeLog({ append }, "chat-test"),
    images: {
      prepare_content: async (image, outputMimeType) => {
        prepare_content(image, outputMimeType);
        return { data: image.data, mimeType: outputMimeType, width: 1, height: 1 };
      },
    },
    onChange,
    onModelEvent,
    onCloseProviderSession,
  });
  onTestFinished(() => chat.close());
  await chat.configure(provider.getModel(), "off");
  return { chat, provider, append, onModelEvent, onCloseProviderSession, prepare_content };
}

/** 每个重开场景独占临时工程，保留真实连接和文件生命周期。 */
async function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-chat-"));
  roots.push(root);
  const file = path.join(root, "project.lg");
  const database = new ProjectDatabase("1.0.0");
  await database.create_project(file);
  return { database, file };
}

/** 新会话复用首次登记时的存储，重开时从工程读取。 */
async function open(
  store: AgentChatStorage,
  created?: Storage,
  tools: ToolRegistration[] = [],
  subagentTools: ToolRegistration[] = [],
) {
  const provider = fauxProvider({ models: [{ id: "chat-model", contextWindow: 256_000 }] });
  const models = createModels();
  const append = vi.fn();
  const onChange = vi.fn<() => void>();
  const { id, data } = (await store.read())!;
  const chat = await AgentChat.open({
    documentKey: data.documentKey ?? id,
    storage: created ?? (await store.open_storage()),
    isNew: created !== undefined,
    readBatch: (cb) => store.read_batch(cb),
    cwd: process.cwd(),
    models,
    tools,
    commonTools: [],
    subagentTools,
    systemPrompt: () => "main-fixture",
    subagentPrompt: "subagent-fixture",
    workspacePrompt: "shared-fixture",
    searchPrompt: () => "",
    skillsPrompt: () => "",
    personalityPrompt: () => "main-personality-fixture",
    instructionPrompt: () => "main-instruction-fixture",
    continueText: () => "继续",
    log: new AgentRuntimeLog({ append }, "chat-test"),
    images: { prepare_content: vi.fn() },
    onChange,
    onModelEvent: vi.fn(),
  });
  return { chat, provider, models, append, onChange, close: () => chat.close() };
}

/** 模拟服务层完整受理和结算一轮输入，返回执行身份供后续操作使用。 */
async function talk(chat: AgentChat, text: string, images: ImageContent[] = []) {
  const exec = chat.begin_execution({ owner: "agent" });
  exec.phase = "running";
  const input = await chat.submit({ text }, { text, images }, exec, "round");
  await chat.run(input, exec);
  await chat.finish_round(exec, exec.controller.signal.aborted ? "stopped" : "success", null);
  chat.execution = null;
  return exec;
}

it("两个并发 Harness 隔离模型与历史；真实 Harness 传递 text/error/image 工具输出并隔离 details", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = await create_chat(undefined, { chatId: "first" });
  const second = await create_chat(undefined, { chatId: "second" });
  first.provider.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("a1");
    },
  ]);
  second.provider.setResponses([fauxAssistantMessage("a2")]);
  const pending = talk(first.chat, "q1");
  try {
    await started.promise;
    await talk(second.chat, "q2");
    expect(second.chat.entries.filter((e) => e.kind === "user_message")).toMatchObject([
      { text: "q2" },
    ]);
  } finally {
    release.resolve();
    await pending;
  }
  expect(first.chat.entries.filter((e) => e.kind === "user_message")).toMatchObject([
    { text: "q1" },
  ]);

  const picture = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
  for (const kind of ["text", "error", "image"] as const) {
    const tool = define_agent_tool({
      name: "result_fixture",
      description: "输出契约",
      parameters: Type.Object({}),
      execute: async () => {
        if (kind === "error") throw new AgentToolError({ code: "fixture_failure" });
        const res = agent_tool_result({ value: "模型可见" });
        return {
          ...res,
          output: [...res.output, ...(kind === "image" ? [picture] : [])],
          details: { privateFact: "宿主" },
        };
      },
    });
    const { chat, provider } = await create_chat(undefined, { tools: [tool] });
    const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
      respond,
    ]);
    await talk(chat, "调用");
    const result = respond.mock.calls[0]![0].messages.findLast((m) => m.role === "toolResult");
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
    expect(JSON.stringify(result?.content)).not.toContain("宿主");
  }
});

it("串行工具按实际启动公开并记录日志（success/stopped）", async () => {
  for (const status of ["success", "stopped"] as const) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tool = define_agent_tool({
      name: "seq_tool",
      description: "串行",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async (_p, api, ctx) => {
        if (api.callId === "first") {
          const signal = ctx.abortSignal!;
          using _l = addAbortListener(signal, () => release.reject(signal.reason));
          started.resolve();
          await release.promise;
        }
        return agent_tool_result({});
      },
    });
    const { chat, provider, append } = await create_chat(undefined, { tools: [tool] });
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
      expect(chat.entries.filter((e) => e.kind === "tool_call")).toMatchObject([
        { status: "running", endedAt: null },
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
    const logs = append.mock.calls
      .map(([p]) => p.content as AgentLogContent)
      .filter((r) => r.event === "tool_start" || r.event === "tool_end");
    expect(logs).toMatchObject(
      status === "success"
        ? [
            { event: "tool_start", tool_call_id: "first" },
            { event: "tool_end", tool_call_id: "first", status },
            { event: "tool_start", tool_call_id: "second" },
            { event: "tool_end", tool_call_id: "second", status },
          ]
        : [
            { event: "tool_start", tool_call_id: "first" },
            { event: "tool_end", tool_call_id: "first", status },
          ],
    );
  }
});

it("异步投影失败拒绝陈旧回执、SDK 扩展异常入日志，排队输入受理失败保留占用草稿", async () => {
  const c1 = await create_chat();
  const fault = new Error("projection failed");
  const refresh = vi.spyOn(AgentChatView.prototype, "refresh").mockImplementationOnce(() => {
    throw fault;
  });
  await expect(
    c1.chat.change((s) => {
      s.doing = "新";
    }),
  ).rejects.toThrow("projection failed");
  refresh.mockRestore();
  await c1.chat.close();
  expect(c1.chat.failure).toBe(fault);
  await expect(c1.chat.flush()).rejects.toBe(fault);

  const c2 = await create_chat(undefined, {
    systemPrompt: () => {
      throw new Error("指令扩展异常");
    },
  });
  const getAuth = vi.spyOn(c2.chat.models, "getAuth");
  c2.provider.setResponses([fauxAssistantMessage("完成")]);
  await talk(c2.chat, "正文");
  expect(getAuth).toHaveBeenCalledTimes(1);
  const failure = c2.append.mock.calls.find(
    ([p]) => (p.content as AgentLogContent).event === "operation_end",
  );
  expect(failure?.[0].error).toMatchObject({ cause_chain: [{ message: "指令扩展异常" }] });

  const { chat, provider } = await create_chat();
  const message = { text: "排队输入" };
  const queued = await chat.change_queue((q) => q.begin_send(q.enqueue(message).id));
  const before = chat.queue.read_snapshot(false);
  const exec = chat.begin_execution({ owner: "agent" });
  const submit = (change?: AgentSubmitOptions["change"]) =>
    chat.submit(message, { text: message.text, images: [] }, exec, "round", {
      queuedId: queued.id,
      change,
    });
  await expect(
    submit(() => {
      throw new Error("提交失败");
    }),
  ).rejects.toThrow("提交失败");
  expect(chat.queue.read_snapshot(false)).toEqual(before);
  provider.setResponses([fauxAssistantMessage("回答")]);
  await chat.run(await submit(), exec);
  expect(chat.queue.has_items).toBe(false);
});

it("供应商身份修订后更新、同分支生成与压缩共用；无切点跳过；截断/溢出恢复边界与起点前停止撤销", async () => {
  const { chat, provider, onModelEvent, onCloseProviderSession } = await create_chat();
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
  provider.setResponses([respond, respond, respond]);

  const short_exec = await talk(chat, "x".repeat(20_000));
  expect(chat.context.compactable).toBe(false);
  expect(await chat.compact("manual", short_exec)).toEqual({ status: "skipped" });

  await chat.revise_assistant(chat.entries.at(-1)!, "修订回答");
  const exec = await talk(chat, "x".repeat(148_000));
  expect(chat.context.compactable).toBe(true);
  onModelEvent.mockClear();
  const before_boundary = chat.read_history_boundary();
  expect(await chat.compact("manual", exec)).toEqual({ status: "success" });
  expect(chat.read_history_boundary()).not.toBe(before_boundary);
  expect(onModelEvent).not.toHaveBeenCalled();
  const ids = respond.mock.calls.map(([, o]) => o?.sessionId);
  expect(ids[1]).not.toBe(ids[0]);
  expect(ids[2]).toBe(ids[1]);
  expect(onCloseProviderSession.mock.calls).toEqual([[ids[0]]]); // 修订淘汰旧分支，压缩仍复用当前会话。

  // 工具进展后允许再次截断恢复；SDK 溢出消耗额度后连续截断结束本轮。
  const tool = define_agent_tool({
    name: "progress",
    description: "进展",
    parameters: Type.Object({}),
    execute: async () => agent_tool_result({ text: "progress ".repeat(14_400) }),
  });
  const history = "history ".repeat(16_000);
  const c2 = await create_chat(undefined, { tools: [tool] });
  c2.provider.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
  await talk(c2.chat, history);
  await talk(c2.chat, history);
  c2.provider.setResponses([
    fauxAssistantMessage("截断一", { stopReason: "length" }),
    fauxAssistantMessage("摘要一"),
    fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("截断二", { stopReason: "length" }),
    fauxAssistantMessage("摘要二"),
    fauxAssistantMessage("恢复完成"),
  ]);
  await talk(c2.chat, "恢复");
  expect(c2.chat.entries.filter((e) => e.kind === "context_compaction")).toMatchObject([
    { status: "success" },
    { status: "success" },
  ]);

  const c3 = await create_chat();
  c3.provider.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
  await talk(c3.chat, history);
  await talk(c3.chat, history);
  c3.provider.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "context_length_exceeded" }),
    fauxAssistantMessage("摘要"),
    fauxAssistantMessage("再截断", { stopReason: "length" }),
  ]);
  await expect(talk(c3.chat, "连续失败")).rejects.toThrow("one compact-and-retry attempt");
});

it("SQLite 重开无写入恢复历史、供应商身份、离线修订、工具图片与多分支压缩，关闭冲刷日志", async () => {
  const { database, file } = await project();
  let store = database.open_agent_store(file);
  const { storage } = await store.create("-t75szF5");
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
  };
  const tool = define_agent_tool({
    name: "preview",
    description: "图",
    parameters: Type.Object({}),
    execute: async () => ({ output: [image], details: {} }),
  });
  const first = await open(store, storage, [tool]);
  let restored: Awaited<ReturnType<typeof open>> | undefined;
  try {
    first.models.setProvider(first.provider.provider);
    await first.chat.configure(first.provider.getModel(), "off");
    const active_resp = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("活动分支"));
    first.provider.setResponses([
      fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("一"),
      fauxAssistantMessage("二"),
      fauxAssistantMessage("摘要"),
      fauxAssistantMessage("旧分支"),
      active_resp,
    ]);
    const history = "history ".repeat(16_000);
    await talk(first.chat, history);
    const exec = await talk(first.chat, history);
    await first.chat.compact("manual", exec);
    const prev = await talk(first.chat, "旧问");
    await first.chat.fork_round(prev.roundId!);
    await talk(first.chat, "活动问");
    const tool_entry = first.chat.entries.find((e) => e.kind === "tool_call")!;
    const expected_entries = structuredClone(first.chat.entries);
    const expected_usage = structuredClone(first.chat.usage);

    first.chat.log.begin_run("closing", "prompt");
    await first.close();
    await store.close();
    expect(first.append).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ event: "run_start", round_id: "closing" }),
      }),
    );

    const open_harness = Harness.open;
    using opened = vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
      const h = await open_harness(...args);
      vi.spyOn(h, "commit");
      return h;
    });
    store = database.open_agent_store(file);
    restored = await open(store);
    expect((await opened.mock.results[0]!.value).commit).not.toHaveBeenCalled();
    expect(restored.chat.entries).toEqual(expected_entries);
    expect(restored.chat.usage).toEqual(expected_usage);
    expect(restored.chat.view.read_tool_image(tool_entry.id, 0)).toEqual(image);

    restored.models.setProvider(restored.provider.provider);
    await restored.chat.configure(restored.provider.getModel(), "off");
    const after_resp = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("续"));
    restored.provider.setResponses([after_resp]);
    await talk(restored.chat, "重开续");
    expect(after_resp.mock.calls[0]![1]?.sessionId).toBe(active_resp.mock.calls[0]![1]?.sessionId);

    await restored.chat.revise_assistant(restored.chat.entries.at(-1)!, "离线修订");
    const rev_resp = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("确认"));
    restored.provider.setResponses([rev_resp]);
    await talk(restored.chat, "核对");
    expect(rev_resp.mock.calls[0]![0].messages).toContainEqual(
      expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "离线修订" }] }),
    );
  } finally {
    await restored?.close();
    await store.close();
    await database.close();
  }
});

it("子会话隔离指令和工具，长回执保存全文，SQLite 重开后可读图片和结算指标", async () => {
  const { database, file } = await project();
  let store = database.open_agent_store(file);
  const { storage } = await store.create("subagent");
  const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
  const preview = define_agent_tool({
    name: "preview",
    description: "图",
    parameters: Type.Object({}),
    execute: async () => ({ output: [image], details: {} }),
  });
  const workDir = "work/subagents/rin";
  const workDirAbs = path.join(path.dirname(file), workDir);
  fs.mkdirSync(workDirAbs, { recursive: true });
  const model = { id: "chat-model", thinkingLevel: "OFF" } as const;
  const delegate = create_agent_subagent_tool(async ([prompt], api, signal) => [
    await first.chat.run_subagent({
      prompt: prompt!,
      batchIndex: 0,
      persona: "rin",
      api,
      signal,
      model,
      workDir,
      workDirAbs,
      finishSpeed: () => 88.5,
    }),
  ]);
  const first = await open(store, storage, [delegate], [preview]);
  // 入口首次可见时立即打开，启动中的子会话不能被当作缺少终态的历史任务。
  let initial: ReturnType<AgentChat["read_subagent_snapshot"]> | undefined;
  first.onChange.mockImplementation(() => {
    const child = first.chat.view.read_subagents({})[0];
    if (child) initial ??= first.chat.read_subagent_snapshot("subagent", child.id);
  });
  let restored: Awaited<ReturnType<typeof open>> | undefined;
  try {
    first.models.setProvider(first.provider.provider);
    await first.chat.configure(first.provider.getModel(), "off");
    const text = "汇报".repeat(AGENT_SUBAGENT_RESULT_MAX_BYTES / 2);
    const child = vi.fn<FauxResponseFactory>(() =>
      fauxAssistantMessage(fauxToolCall("preview", {}), { stopReason: "toolUse" }),
    );
    const main = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("汇总"));
    first.provider.setResponses([
      fauxAssistantMessage(fauxToolCall("subagent", { prompts: ["核对"] }), {
        stopReason: "toolUse",
      }),
      child,
      fauxAssistantMessage(text),
      main,
    ]);
    await talk(first.chat, "派发");
    expect((await initial)?.entries[0]).toMatchObject({ status: "running", endedAt: null });

    // 只看模型实际收到的消息，不依赖内置指令内容。
    const childMessages = child.mock.calls[0]![0].messages;
    const mainMessages = main.mock.calls[0]![0].messages;
    expect(getCurrentSystemPrompt(childMessages)).toContain("subagent-fixture");
    expect(getCurrentSystemPrompt(childMessages)).toContain("shared-fixture");
    expect(getCurrentSystemPrompt(childMessages)).not.toContain("main-fixture");
    expect(getCurrentSystemPrompt(childMessages)).not.toContain("main-personality-fixture");
    expect(getCurrentSystemPrompt(childMessages)).not.toContain("main-instruction-fixture");
    expect(getCurrentSystemPrompt(mainMessages)).not.toContain("subagent-fixture");
    expect(getCurrentSystemPrompt(mainMessages)).toContain(
      "<custom_personality>\nmain-personality-fixture\n</custom_personality>",
    );
    expect(getCurrentSystemPrompt(mainMessages)).toContain(
      "<custom_instruction>\nmain-instruction-fixture\n</custom_instruction>",
    );
    expect(getCurrentTools(childMessages).map((t) => t.name)).toEqual(["preview"]);
    const result = mainMessages.find((m) => m.role === "toolResult")!;
    const raw = result.content.find((part) => part.type === "text")!.text;
    const { results } = JSON.parse(raw) as { results: AgentSubagentToolResult[] };
    const report = results[0]!;
    expect(report.truncated).toBe(true);
    expect(Buffer.byteLength(report.result)).toBeLessThanOrEqual(AGENT_SUBAGENT_RESULT_MAX_BYTES);
    expect(fs.readFileSync(path.join(path.dirname(file), report.result_file!), "utf8")).toBe(text);

    const summaries = first.chat.view.read_subagents({});
    const { id } = summaries[0]!;
    const snapshot = await first.chat.read_subagent_snapshot("subagent", id);
    const tool = snapshot.entries.find((entry) => entry.kind === "tool_call")!;
    expect(snapshot.model).toEqual(model);
    expect(snapshot.entries[0]).toMatchObject({ status: "success", averageTokensPerSecond: 88.5 });
    expect(snapshot.context.tokens).toBeGreaterThan(0);
    expect(snapshot.usage.output).toBeGreaterThan(0);
    const usage = first.chat.usage;
    expect(usage.output).toBeGreaterThan(snapshot.usage.output);

    await first.close();
    await store.close();
    store = database.open_agent_store(file);
    restored = await open(store);
    expect(restored.chat.usage).toEqual(usage);
    expect(restored.chat.view.read_subagents({})).toEqual(summaries);
    expect(await restored.chat.read_subagent_snapshot("subagent", id)).toEqual(snapshot);
    expect(await restored.chat.read_subagent_tool_image(id, tool.id, 0)).toEqual(image);

    // 新轮次没有委派时仍可由摘要打开旧会话。
    restored.models.setProvider(restored.provider.provider);
    await restored.chat.configure(restored.provider.getModel(), "off");
    restored.provider.setResponses([fauxAssistantMessage("完成")]);
    await talk(restored.chat, "追问");
    expect(restored.chat.view.read_subagents({})).toEqual(summaries);
  } finally {
    await first.close();
    await restored?.close();
    await store.close();
    await database.close();
  }
});

it("遗留工具任务仅取消收尾且不重跑，缺少产品文档时拒绝打开", async () => {
  const { database, file } = await project();
  const store = database.open_agent_store(file);
  try {
    const { storage } = await store.create("session1");
    const models = createModels();
    const provider = fauxProvider();
    models.setProvider(provider.provider);
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
    ]);
    const started = Promise.withResolvers<void>();
    const execute = vi.fn(async (_p, _a, ctx) => {
      started.resolve();
      await new Promise<void>((_r, reject) =>
        ctx.abortSignal.addEventListener("abort", () => reject(new Error("closed")), {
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
            description: "等",
            parameters: Type.Object({}),
            replay: "unsafe",
            execute,
          }),
        ],
      }),
    );
    const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
    const conv = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: provider.getModel().provider, modelId: provider.getModel().id } },
      init: async (tx, id) => {
        const s = await tx.doc(AgentChatDoc, "session1", null);
        s.activeConversationId = id;
        s.queue = {
          paused: true,
          items: [
            {
              id: "empty",
              text: "",
              attachments: [{ kind: "file" }],
              status: "queued",
              createdAt: 1,
            },
            { id: "kept", text: "留", status: "queued", createdAt: 2 },
          ],
        };
        s.commands.unsubmitted = { kind: "send", request: {}, status: "pending" };
        const start = await tx.appendEntry(id, { kind: "test.start" });
        s.inputs.request = { roundId: "round", message: { text: "执行" }, delivery: "round" };
        s.rounds.round = {
          checkpoint: start.id,
          status: "running",
          endedAt: null,
          averageTokensPerSecond: null,
        };
      },
    });
    await conv.submit({ type: "input", content: "执行", requestId: "request" }, BACKGROUND_CONTEXT);
    await started.promise;
    await harness.close(BACKGROUND_CONTEXT);

    const restored = await open(store);
    try {
      expect(execute).toHaveBeenCalledOnce();
      expect(restored.chat.queue.read_snapshot(true).items).toEqual([
        { id: "kept", text: "留", status: "queued", createdAt: 2 },
      ]);
      expect(restored.chat.entries).toContainEqual(
        expect.objectContaining({ kind: "tool_call", status: "stopped" }),
      );
    } finally {
      await restored.close();
    }
  } finally {
    await store.close();
    await database.close();
  }

  const p2 = await project();
  const s2 = p2.database.open_agent_store(p2.file);
  try {
    const { storage } = await s2.create("missing-doc");
    const h = await Harness.open(
      storage,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    await h.root(BACKGROUND_CONTEXT);
    await h.close(BACKGROUND_CONTEXT);
    await expect(open(s2)).rejects.toMatchObject({ code: "file.invalid_structure" });
  } finally {
    await s2.close();
    await p2.database.close();
  }
});

it("压缩后修订早期输入在受理时切换分支并采用新模型，SQLite 重开只激活已受理分支", async () => {
  const { chat, provider } = await create_chat();
  provider.setResponses([
    fauxAssistantMessage("原答"),
    fauxAssistantMessage("一"),
    fauxAssistantMessage("二"),
    fauxAssistantMessage("摘要"),
  ]);
  await talk(chat, "原问");
  const prefix = structuredClone(chat.entries);
  await talk(chat, "历史内容 ".repeat(16_000));
  const later = await talk(chat, "后续内容 ".repeat(16_000));
  expect(await chat.compact("manual", later)).toEqual({ status: "success" });

  const active = chat.state.activeConversationId;
  await chat.change((s) => {
    s.commands.revision = { kind: "revise", request: {}, status: "pending" };
    s.doing = "旧";
  });
  await chat.change_queue((q) => q.enqueue({ text: "旧队列" }));
  const replacement = fauxProvider({
    models: [{ id: "replacement", reasoning: true, contextWindow: 256_000 }],
  });
  chat.models.setProvider(replacement.provider);
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("新答"));
  replacement.setResponses([respond]);

  const conversation = await chat.fork_user_revision(
    chat.entries[0]!,
    replacement.getModel(),
    "high",
  );
  expect(chat.state.activeConversationId).toBe(active);
  const revision_command = { id: "revision", kind: "revise", request: {} } as const;
  const exec = chat.begin_execution({ owner: "agent" }, revision_command);
  exec.phase = "running";
  const accepted = await chat.submit(
    { text: "新问" },
    { text: "新问", images: [] },
    exec,
    "round",
    { conversation },
  );
  expect(chat.state.activeConversationId).not.toBe(active);
  expect(chat.state.doing).toBeNull();
  expect(chat.queue.read_snapshot(false).items).toEqual([]);
  await chat.run(accepted, exec);
  await chat.finish_round(exec, "success", null);
  chat.execution = null;
  expect(respond.mock.calls[0]![1]?.reasoning).toBe("high");
  expect(respond.mock.calls[0]![3].id).toBe("replacement");
  await expect(chat.fork_round(prefix[0]!.id)).rejects.toThrow();

  // SQLite 重开只激活已受理修订分支（覆盖 rollback 与 accepted）。
  for (const admitted of [false, true]) {
    const { database, file } = await project();
    let store = database.open_agent_store(file);
    const first = await open(store, (await store.create("rev-rec")).storage);
    first.models.setProvider(first.provider.provider);
    await first.chat.configure(first.provider.getModel(), "off");
    first.provider.setResponses([fauxAssistantMessage("原答"), fauxAssistantMessage("新答")]);
    await talk(first.chat, "原问");
    await first.chat.change((s) => {
      s.doing = "旧";
    });
    await first.chat.change_queue((q) => q.enqueue({ text: "旧队列" }));
    const conv = await first.chat.fork_user_revision(
      first.chat.entries[0]!,
      first.provider.getModel(),
      "off",
    );
    const ex = first.chat.begin_execution({ owner: "agent" }, revision_command);
    const p = first.chat.submit({ text: "新问" }, { text: "新问", images: [] }, ex, "round", {
      conversation: conv,
      change: () => {
        if (!admitted) throw new Error("回滚");
      },
    });
    if (admitted) await p;
    else await expect(p).rejects.toThrow("回滚");
    await first.close();
    await store.close();

    store = database.open_agent_store(file);
    const restored = await open(store);
    try {
      expect(restored.chat.state.commands.revision?.status).toBe(admitted ? "accepted" : undefined);
      expect(restored.chat.entries[0]).toMatchObject({ text: admitted ? "新问" : "原问" });
      expect(restored.chat.state.doing).toBe(admitted ? null : "旧");
    } finally {
      await restored.close();
      await store.close();
      await database.close();
    }
  }
});

it("model 系统提示段仅对非 ACP 且非默认占位型号注入，并随切换做最小补丁", async () => {
  const { chat, provider } = await create_chat();
  const placeholder = fauxProvider({
    provider: "placeholder-provider",
    models: [{ id: NO_MODEL_REQUIRED, contextWindow: 256_000 }],
  });
  const next = fauxProvider({
    provider: "next-provider",
    models: [{ id: "qwen4-35b-a3b", contextWindow: 256_000 }],
  });
  const acp = fauxProvider({
    provider: "antigravity-acp",
    models: [{ id: "acp-model", contextWindow: 256_000 }],
  });
  chat.models.setProvider(placeholder.provider);
  chat.models.setProvider(next.provider);
  chat.models.setProvider(acp.provider);

  const prompts: string[] = [];
  const patches: (Record<string, string | null> | undefined)[] = [];
  const capture: FauxResponseFactory = (context) => {
    prompts.push(getCurrentSystemPrompt(context.messages));
    const latest = context.messages.findLast((message) => message.role === "system");
    patches.push(latest?.role === "system" ? latest.sections : undefined);
    return fauxAssistantMessage("收到");
  };

  provider.setResponses([capture]);
  await talk(chat, "首轮");
  expect(prompts[0]).toContain("<model>\nYou are powered by the model chat-model\n</model>");

  await chat.configure(next.getModel(), "off");
  next.setResponses([capture]);
  await talk(chat, "切模型");
  expect(patches[1]).toEqual({
    model: "<model>\nYou are powered by the model qwen4-35b-a3b\n</model>",
  });

  await chat.configure(acp.getModel(), "off");
  acp.setResponses([capture]);
  await talk(chat, "切 ACP");
  expect(patches[2]).toEqual({ model: null });
  expect(prompts[2]).not.toContain("<model>");

  await chat.configure(placeholder.getModel(), "off");
  placeholder.setResponses([capture]);
  await talk(chat, "默认占位");
  expect(prompts[3]).not.toContain("<model>");
});

it("响应头前断连保留原因链，重试成功只在助手消息附带本次请求指标", async () => {
  const { chat, provider, append } = await create_chat();
  const socket = new Error("other side closed");
  const body = "提问"; // 非 ASCII 请求区分 UTF-8 字节数与字符数。
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError("fetch failed", { cause: socket }))
    .mockResolvedValueOnce(new Response("完成"));
  vi.stubGlobal("fetch", send);
  const respond: FauxResponseFactory = async (_, options) => {
    const response = await options!.fetch!("https://model.test", { method: "POST", body });
    return fauxAssistantMessage(await response.text());
  };
  provider.setResponses([respond, respond]);
  await talk(chat, "提问");
  const logs = append.mock.calls.map(([payload]) => payload);
  const failures = logs.filter((p) => (p.content as AgentLogContent).event === "model_request");
  expect(failures).toMatchObject([
    {
      level: "warning",
      error: { cause_chain: [{ message: "fetch failed" }, { message: socket.message }] },
      content: {
        operation: "generation",
        attempt: 1,
        retry_delay_ms: expect.any(Number),
        request_bytes: Buffer.byteLength(body),
        ttfb_ms: expect.any(Number),
      },
    },
  ]);
  expect(failures[0]?.content).not.toHaveProperty("http_status");
  expect(logs.map((p) => p.content)).toContainEqual(
    expect.objectContaining({
      event: "message",
      role: "assistant",
      request: expect.objectContaining({
        http_status: 200,
        model_id: provider.getModel().id,
        request_bytes: Buffer.byteLength(body),
      }),
    }),
  );
});

it("主动停止在途请求不记模型失败", async () => {
  const { chat, provider, append } = await create_chat();
  const started = Promise.withResolvers<void>();
  provider.setResponses([
    async (_, options) => {
      const signal = options!.signal!;
      started.resolve();
      return new Promise<never>((_, reject) =>
        addAbortListener(signal, () => reject(signal.reason)),
      );
    },
  ]);
  const running = talk(chat, "中止");
  await started.promise;
  chat.execution!.stop_reason = "user";
  chat.execution!.controller.abort();
  await chat.stop();
  await running;
  expect(
    append.mock.calls.some(([p]) => (p.content as AgentLogContent).event === "model_request"),
  ).toBe(false);
});

it("摘要请求被拒绝时独立记录 HTTP 状态，不计入正文", async () => {
  const { chat, provider, append, onModelEvent } = await create_chat();
  vi.stubGlobal("fetch", async () => new Response(null, { status: 400 }));
  provider.setResponses([
    fauxAssistantMessage("一"),
    fauxAssistantMessage("二"),
    async (_, options) => {
      const response = await options!.fetch!("https://model.test");
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: String(response.status),
      });
    },
  ]);
  await talk(chat, "x".repeat(20_000));
  const exec = await talk(chat, "x".repeat(148_000));
  onModelEvent.mockClear();
  expect(await chat.compact("manual", exec)).toMatchObject({ status: "error" });
  expect(onModelEvent).not.toHaveBeenCalled();
  const failures = append.mock.calls
    .map(([p]) => p)
    .filter((p) => (p.content as AgentLogContent).event === "model_request");
  expect(failures).toMatchObject([
    {
      level: "error",
      content: { operation: "compaction", attempt: 1, http_status: 400, retryable: false },
    },
  ]);
});

it("空闲会话在工程文件被删除后可无盘关闭且不重建空文件", async () => {
  const { database, file } = await project();
  const store = database.open_agent_store(file);
  const { chat } = await open(store, (await store.create("chat-deleted")).storage);
  fs.rmSync(file, { force: true });

  await expect(chat.close()).resolves.toBeUndefined();
  await store.close();
  await database.close();
  expect(fs.existsSync(file)).toBe(false);
});

/** 让真实的请求观测器拿到 HTTP 状态，SDK 终帧另行提供错误正文。 */
function rejected_request(status: number, errorMessage: string, partial = ""): FauxResponseFactory {
  vi.stubGlobal("fetch", async () => new Response(null, { status }));
  return async (context, options) => {
    await options!.fetch!("https://gateway.test", {
      method: "POST",
      body: JSON.stringify(context.messages),
    });
    return fauxAssistantMessage(partial || [], { stopReason: "error", errorMessage });
  };
}

const pictures: ImageContent[] = Array.from({ length: 4 }, (_, i) => ({
  type: "image",
  mimeType: "image/webp",
  data: String(i).repeat(4000),
}));

/** 网关测试只在第一条用户消息中附图。 */
function first_images(messages: Message[]): ImageContent[] {
  const user = messages.find((message) => message.role === "user")!;
  return typeof user.content === "string"
    ? []
    : user.content.filter((part) => part.type === "image");
}

it("Vercel 遇到 413 时复用 JPEG 减图重试，保留失败诊断且只发布一次回复", async () => {
  const { chat, provider, append, onModelEvent, prepare_content } = await create_chat();
  const vercel = fauxProvider({
    provider: "vercel-ai-gateway",
    api: "openai-completions",
    models: [{ id: "vercel-model", contextWindow: 256_000 }],
  });
  const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("完成"));
  vercel.setResponses([rejected_request(413, "413 Request Entity Too Large"), respond]);
  chat.models.setProvider(vercel.provider);
  await chat.configure(vercel.getModel(), "off");
  await talk(chat, "看图", pictures);
  const retry = first_images(respond.mock.calls[0]![0].messages);
  expect(retry.length).toBeGreaterThan(0);
  expect(retry.length).toBeLessThan(pictures.length);
  expect(retry.every((part) => part.mimeType === "image/jpeg")).toBe(true);
  expect(onModelEvent.mock.calls.filter(([event]) => event.type === "start")).toHaveLength(1);
  const events = append.mock.calls.map(([p]) => p.content as AgentLogContent);
  expect(events.some((e) => e.event === "compaction_start")).toBe(false);
  expect(events).toContainEqual(
    expect.objectContaining({
      event: "model_request",
      status: "error",
      http_status: 413,
      retryable: true,
    }),
  );

  // 切回普通网关后，历史仍有全部原图。
  provider.setResponses([respond]);
  await chat.configure(provider.getModel(), "off");
  await talk(chat, "换回");
  expect(first_images(respond.mock.calls[1]![0].messages)).toEqual(pictures);
  expect(prepare_content).toHaveBeenCalledTimes(pictures.length);
});

it("纯文本 413 仍由 SDK 压缩后恢复", async () => {
  const { chat, provider } = await create_chat();
  provider.setResponses([
    fauxAssistantMessage("首答"),
    rejected_request(413, "413 Request Entity Too Large"),
    fauxAssistantMessage("摘要"),
    fauxAssistantMessage("压后成功"),
  ]);
  await talk(chat, "x".repeat(40_000));
  await talk(chat, "x".repeat(120_000));
  expect(chat.entries).toContainEqual(
    expect.objectContaining({ kind: "context_compaction", status: "success" }),
  );
});

const image_limit_error =
  'Mistral API error (400): {"code":"3051","message":"Total number of images exceeds the maximum allowed of 2."}';

/** 通过 SDK 的模拟供应商复现 Mistral 的协议和错误体。 */
async function create_mistral_chat() {
  const { chat } = await create_chat();
  const provider = fauxProvider({ api: "mistral-conversations", provider: "mistral" });
  chat.models.setProvider(provider.provider);
  await chat.configure(provider.getModel(), "off");
  return { chat, provider };
}

it("Mistral 3051 的张数限制在同一网关复用，切换网关后仍能发送完整历史", async () => {
  const { chat, provider } = await create_mistral_chat();
  const counts: number[] = [];
  const respond: FauxResponseFactory = (context) => {
    counts.push(first_images(context.messages).length);
    return fauxAssistantMessage("完成");
  };
  provider.setResponses([rejected_request(400, image_limit_error), respond, respond, respond]);
  await talk(chat, "看图", pictures);
  await talk(chat, "继续");
  provider.models[0]!.baseUrl = "https://other.test";
  await chat.configure(provider.getModel(), "off");
  await talk(chat, "换网关");
  expect(counts).toEqual([2, 2, 4]);
});

it("已有部分输出时透传图片上限错误，避免重发产生重复内容", async () => {
  const { chat, provider } = await create_mistral_chat();
  provider.setResponses([rejected_request(400, image_limit_error, "部分回复")]);
  await expect(talk(chat, "看图", pictures)).rejects.toThrow("3051");
});

/** 统计单次请求中全部用户与工具消息实际携带的图片数。 */
function sent_image_count(messages: Message[]): number {
  let count = 0;
  for (const message of messages) {
    if (
      (message.role === "user" || message.role === "toolResult") &&
      Array.isArray(message.content)
    ) {
      for (const part of message.content) if (part.type === "image") count++;
    }
  }
  return count;
}

it("同分支沿用已省略水位稳定前缀，分叉与压缩重置水位但保留网关上限", async () => {
  const { chat, provider } = await create_chat();
  const seen: number[] = [];
  const respond: FauxResponseFactory = (context) => {
    seen.push(sent_image_count(context.messages));
    return fauxAssistantMessage("完成");
  };
  const limit_three = "400 At most 3 images are allowed per request.";
  provider.setResponses([
    respond, // 轮 1：2 张，正常通过
    rejected_request(400, limit_three), // 轮 2：累计 4 张，探明上限 3 张
    respond, // 轮 2 原地重试：撤整条轮 1（omitted = 2），保住轮 2 的 2 张
    respond, // 轮 3：追加 1 张，沿用 omitted = 2 剩 3 张未超限，不再次撤图
    respond, // 分叉回轮 1 后追问：omitted 重置为 0，恢复轮 1 的 2 张
    respond, // 分叉后追加 2 张（累计 4 张 > 已保留上限 3）：直接撤轮 1 发 2 张，不再撞 400
    respond, // 压前长文本轮：同分支沿用 omitted = 2
    fauxAssistantMessage("摘要"), // 手动压缩刷新 history_boundary
    respond, // 压缩后新发 2 张：omitted 重置为 0，正常发 2 张
    respond, // 压缩后再发 2 张（累计 4 张 > 已保留上限 3）：直接撤旧留 2 张，不再撞 400
  ]);

  await talk(chat, "一", pictures.slice(0, 2));
  const first_round_id = chat.entries.find((entry) => entry.kind === "user_message")!.id;
  await talk(chat, "二", pictures.slice(2, 4));
  await talk(chat, "三", pictures.slice(0, 1));

  await chat.fork_round(first_round_id);
  await talk(chat, "分叉追问");
  await talk(chat, "分叉附图", pictures.slice(2, 4));

  const compact_exec = await talk(chat, "x".repeat(160_000));
  expect(await chat.compact("manual", compact_exec)).toEqual({ status: "success" });
  await talk(chat, "压后一", pictures.slice(0, 2));
  await talk(chat, "压后二", pictures.slice(2, 4));

  expect(seen).toEqual([2, 2, 3, 2, 2, 2, 2, 2]);
});

it("三大动态系统节只在变化时按顺序追加尾块，穿透模型补丁、转义同名标签并按分叉历史比对", async () => {
  let skills = "";
  let personality = "初始角色</custom_personality>与 **加粗**";
  let instruction = "   ";
  const { chat, provider } = await create_chat(undefined, {
    skillsPrompt: () => skills,
    personalityPrompt: () => personality,
    instructionPrompt: () => instruction,
  });
  const alt = fauxProvider({
    provider: "alt-provider",
    models: [{ id: "alt-model", contextWindow: 256_000 }],
  });
  chat.models.setProvider(alt.provider);
  const requests: Message[][] = [];
  const capture: FauxResponseFactory = ({ messages }) => {
    requests.push(messages);
    return fauxAssistantMessage("完成");
  };
  provider.setResponses(Array.from({ length: 5 }, () => capture));
  alt.setResponses([capture]);

  const catalog = "<available_skills>alpha</available_skills>";
  await talk(chat, catalog); // 用户直接粘贴标签不能冒充宿主尾块
  const first = chat.entries.find((entry) => entry.kind === "user_message")!;
  // 空白指令整节省略，角色设定不双重包裹且仅转义同名标签。
  const baseline = getCurrentSystemPrompt(requests[0]!);
  expect(baseline).toContain(
    "<custom_personality>\n初始角色&lt;/custom_personality&gt;与 **加粗**\n</custom_personality>",
  );
  expect(baseline).not.toContain("<custom_personality>\n<custom_personality>");
  expect(baseline).not.toContain("<custom_instruction>");

  // 切换模型产生增量 SystemEntry 补丁后，仍能穿透补丁比对基线，仅追加发生变化的节。
  await chat.configure(alt.getModel(), "off");
  skills = catalog;
  instruction = "始终简洁";
  await talk(chat, "更新两项");
  expect(chat.entries.findLast((entry) => entry.kind === "user_message")?.text).toBe("更新两项");

  await chat.configure(provider.getModel(), "off");
  await talk(chat, "不变");

  // 分叉回首轮（仅有初始角色，无技能与指令）后，按目标分支重新补齐变化节。
  await chat.fork_round(first.id);
  await talk(chat, "分叉");

  // 同时清空三项，每项各发一次空覆盖标签，后续不再重复发送。
  skills = "";
  personality = "";
  instruction = " \t ";
  await talk(chat, "清空全部");
  await talk(chat, "仍为空");

  for (const messages of requests) {
    expect(getCurrentSystemPrompt(messages)).not.toContain(catalog);
    expect(getCurrentSystemPrompt(messages)).not.toContain("<custom_instruction>");
  }
  expect(
    requests.map((messages) => messages.findLast((message) => message.role === "user")?.content),
  ).toEqual([
    [{ type: "text", text: catalog }],
    [
      { type: "text", text: "更新两项" },
      { type: "text", text: catalog },
      { type: "text", text: "<custom_instruction>\n始终简洁\n</custom_instruction>" },
    ],
    [{ type: "text", text: "不变" }],
    [
      { type: "text", text: "分叉" },
      { type: "text", text: catalog },
      { type: "text", text: "<custom_instruction>\n始终简洁\n</custom_instruction>" },
    ],
    [
      { type: "text", text: "清空全部" },
      { type: "text", text: "<available_skills></available_skills>" },
      { type: "text", text: "<custom_personality></custom_personality>" },
      { type: "text", text: "<custom_instruction></custom_instruction>" },
    ],
    [{ type: "text", text: "仍为空" }],
  ]);
});

it("压缩重建最新系统动态节，保留的长消息末尾连续旧尾块被一次性截除", async () => {
  let skills = "<available_skills>alpha</available_skills>";
  let personality = "角色A";
  let instruction = "指令A";
  const { chat, provider } = await create_chat(undefined, {
    skillsPrompt: () => skills,
    personalityPrompt: () => personality,
    instructionPrompt: () => instruction,
  });
  const requests: Message[][] = [];
  const capture: FauxResponseFactory = ({ messages }) => {
    requests.push(messages);
    return fauxAssistantMessage("完成");
  };
  provider.setResponses([capture, capture, fauxAssistantMessage("摘要"), capture, capture]);
  await talk(chat, "首轮");
  skills = "<available_skills>beta</available_skills>";
  personality = "角色B";
  instruction = "指令B";
  const long = "x".repeat(160_000); // 超过压缩保留预算，使最后一轮连同三份尾块一起留下
  const execution = await talk(chat, long);
  expect(await chat.compact("manual", execution)).toEqual({ status: "success" });
  skills = "<available_skills>gamma</available_skills>";
  personality = "角色C";
  instruction = "";
  const baseline_skills = skills;
  await talk(chat, "压缩后");
  skills = "<available_skills>delta</available_skills>";
  instruction = "指令D";
  await talk(chat, "再次变更");
  for (const messages of requests.slice(2)) {
    const prompt = getCurrentSystemPrompt(messages);
    expect(prompt).toContain(baseline_skills);
    expect(prompt).toContain("<custom_personality>\n角色C\n</custom_personality>");
    expect(prompt).not.toContain("<custom_instruction>");
    const users = messages.filter((message) => message.role === "user");
    expect(users.at(1)?.content).toEqual([{ type: "text", text: long }]);
  }
  expect(requests[2]!.at(-1)?.content).toEqual([{ type: "text", text: "压缩后" }]);
  expect(requests[3]!.at(-1)?.content).toEqual([
    { type: "text", text: "再次变更" },
    { type: "text", text: skills },
    { type: "text", text: "<custom_instruction>\n指令D\n</custom_instruction>" },
  ]);
});
