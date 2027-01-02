import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type FauxResponseStep,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

import { read_json_string, type JsonRecord } from "../../domain/json";
import { normalize_model_config } from "../../domain/model";
import {
  create_agent_skill_display_descriptions,
  type AgentChatChange,
  type AgentChatEvent,
  type AgentChatModelBinding,
} from "../../shared/agent";
import { AGENT_SUBAGENT_MAX_CONCURRENCY } from "../../shared/agent-subagent";
import { AppError } from "../../shared/error";
import type { LogAppendPayload } from "../../shared/log";
import { uploaded_file } from "../../test/agent-upload-fixture";
import { workspace_execution } from "../../test/agent-workspace-fixture";
import { providers } from "../../test/model-provider-fixture";
import { create_pi_model_catalog_fixture } from "../../test/pi-model-catalog-fixture";
import { AcpService } from "../acp/acp-service";
import { BatchTaskCompletionError } from "../batch-task/batch-task-runtime";
import { AgentChatStorage } from "../database/agent-chat-storage";
import { AgentDatabaseAccess } from "../database/agent-database-access";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import { LogWriter } from "../log/log-manager";
import { find_runtime_model_by_id, resolve_model_for_usage } from "../model/model-config-resolver";
import { GlobalOperationGate, ProjectOperationGate } from "../runtime-operation-gate";
import { AgentSkillsService } from "./agent-skills-service";
import { AgentSystemSkillService } from "./agent-system-skill-service";
import type { AgentSkillPackage } from "./agent-skills";
import {
  AGENT_SUBAGENT_BATCH_RESULT_MAX_BYTES,
  AGENT_SUBAGENT_RESULT_MAX_BYTES,
  type AgentSubagentToolResult,
} from "./agent-subagent";
import { AgentToolError } from "./tool-definition";
import type { AgentWorkspacePort } from "./workspace/service";

const builtin_catalog = create_pi_model_catalog_fixture();
const next_model_catalog = create_pi_model_catalog_fixture([
  {
    id: "next-model",
    api: "openai-completions",
    provider: "openai",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 16_000,
  },
]);

const skill_test_fixture = (() => {
  const app_root = "/virtual/linguagacha-agent-service-test";
  const skill_root = `${app_root}/user-skills`;
  const mk = (
    name: string,
    zh: string,
    en: string,
    extra: Partial<AgentSkillPackage> = {},
  ): AgentSkillPackage => ({
    name,
    source: "user",
    userManageable: true,
    description: zh,
    visible: true,
    disableModelInvocation: false,
    filePath: `${skill_root}/${name}/SKILL.md`,
    displayDescriptions: create_agent_skill_display_descriptions(en, { "zh-CN": zh }),
    ...extra,
  });
  const skills = [
    mk("glossary-audit", "审校术语", "Review glossary"),
    mk("corpus-search", "检索语料", "Search corpus", { disableModelInvocation: true }),
    mk("internal-guidance", "内部指导", "Internal guidance", { visible: false }),
  ];
  const snapshots = skills
    .slice(0, 2)
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map(({ name, displayDescriptions }) => ({ name, displayDescriptions }));
  return { app_root, skill_root, skills, snapshots, loader: vi.fn(() => skills) };
})();

const agent_resource_fixture = vi.hoisted(() => ({
  system_prompt: "system-prompt-fixture",
  system_prompt_loader: vi.fn(() => "system-prompt-fixture"),
}));
const agent_model_registrar = vi.hoisted(() => vi.fn());
const TEST_COMPACTION_CONTEXT_WINDOW = 65_001;
const FAKE_SCRIPT = "console.log(JSON.stringify({ items: [] }));";

type FakeMode =
  | "success"
  | "question"
  | "write"
  | "error"
  | "tools_error"
  | "pending"
  | "retry"
  | "streaming"
  | "thinking"
  | "tool_only"
  | "invalid_tool"
  | "tool_compaction"
  | "overflow"
  | "length"
  | "tools";

const { initial_state, fake_state } = vi.hoisted(() => {
  const initial_state = () => ({
    mode: "success" as FakeMode,
    length_responses_remaining: 0,
    batch_translation: null as JsonRecord | null, // 模拟主控实际提交的工具参数。
    media_mode: false,
    batch_request_usage: "media" as "agent" | "batch_translation" | "media",
    thinking_downgrade: undefined as boolean | undefined,
    batch_request_on_retry: false,
    batch_retries: 0,
    abort_count: 0,
    system_prompts: [] as string[],
    prompts: [] as string[],
    model_ids: [] as string[],
    request_model_limits: [] as Array<{ contextWindow: number; maxTokens: number }>,
    release_pending: null as (() => void) | null,
    hold_idle: false,
    hold_tool_execution: false,
    release_tool_execution: null as (() => void) | null,
    context_window: 288_000,
    max_tokens: 32_000,
    model_call_count: 0,
    summary_failures_remaining: 0,
    hold_next_summary: false,
    release_summary: null as (() => void) | null,
    request_kinds: [] as Array<"model" | "summary">,
    model_contexts: [] as TranscriptContext["messages"][],
    summary_contexts: [] as TranscriptContext["messages"][],
    hold_auth: false,
    auth_wait: null as Promise<void> | null,
    release_auth: null as (() => void) | null,
    stream_token_size: 10_000,
    stream_tokens_per_second: undefined as number | undefined,
    respond: null as ((context: TranscriptContext) => AssistantMessage) | null, // 并发会话按各自历史决定下一步
  });
  return { initial_state, fake_state: initial_state() };
});

vi.mock("./agent-skills", async (orig) => ({
  ...(await orig<typeof import("./agent-skills")>()),
  scan_agent_skill_source: async (source: "builtin" | "user"): Promise<AgentSkillPackage[]> =>
    source === "user" ? skill_test_fixture.loader() : [],
}));
vi.mock("./agent-system-prompt", async (orig) => ({
  ...(await orig<typeof import("./agent-system-prompt")>()),
  load_agent_system_prompt: agent_resource_fixture.system_prompt_loader,
  load_agent_subagent_prompt: () => "subagent-prompt-fixture",
  load_agent_personality: () => "default-personality-fixture",
}));
vi.mock("./agent-model", async (orig) => ({
  ...(await orig<typeof import("./agent-model")>()),
  register_agent_model: agent_model_registrar,
}));

import { UNATTENDED_PROMPT } from "./agent-chat";
import { AgentService, load_agent_resources } from "./agent-service";

const fake_streams: ProviderStreams = {
  stream: (m, c, o) => create_fake_stream(m, c, o),
  streamSimple: (m, c, o) => create_fake_stream(m, c, o),
};

/** 记录 Pi 实际发出的上下文，分别驱动正文生成和压缩请求。 */
function create_fake_stream(
  model: Model<string>,
  context: TranscriptContext,
  options: StreamOptions | undefined,
) {
  const is_summary =
    getCurrentSystemPrompt(context.messages)?.includes("context summarization assistant") === true;
  fake_state.request_kinds.push(is_summary ? "summary" : "model");
  if (is_summary) fake_state.summary_contexts.push(structuredClone(context.messages));
  else {
    fake_state.model_call_count += 1;
    fake_state.model_contexts.push(structuredClone(context.messages));
  }
  fake_state.system_prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
  fake_state.prompts.push(read_last_user_text(context));
  fake_state.model_ids.push(model.id);
  fake_state.request_model_limits.push({
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  });
  const hold_summary = is_summary && fake_state.hold_next_summary;
  if (hold_summary) fake_state.hold_next_summary = false;
  const faux = createFauxCore({
    api: model.api,
    provider: model.provider,
    tokenSize: { min: fake_state.stream_token_size, max: fake_state.stream_token_size },
    ...(fake_state.stream_tokens_per_second === undefined
      ? {}
      : { tokensPerSecond: fake_state.stream_tokens_per_second }),
  });
  const response: FauxResponseStep = hold_summary
    ? async (_c, o) => await wait_gate("summary", o?.signal)
    : is_summary
      ? create_summary_response()
      : create_fake_response(context);
  faux.setResponses([response]);
  return faux.streamSimple(model, context, options);
}

/** 沿用工程的模型选择规则，用可暂停的本地供应商替代远端鉴权和生成。 */
function register_fake_model(
  runtime: MutableModels,
  config: JsonRecord,
  api = "faux",
  binding: AgentChatModelBinding | null = null,
) {
  const bound = binding === null ? null : find_runtime_model_by_id(config, binding.id, providers);
  const base = bound ?? resolve_model_for_usage(config, "agent", providers);
  const selected = base?.id ?? "active";
  const model_id = selected === "next" ? "next-model" : "test-model";
  const effective_level = bound !== null ? binding!.thinkingLevel : (base?.thinking.level ?? "OFF");
  const model_config =
    base === null
      ? normalize_model_config(null, read_json_string(selected))
      : { ...base, thinking: { level: effective_level } };
  const model = {
    id: model_id,
    name: model_id,
    api,
    provider: "faux",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text" as const, "image" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: fake_state.context_window,
    maxTokens: fake_state.max_tokens,
  };
  runtime.setProvider(
    createProvider({
      id: "faux",
      auth: {
        apiKey: {
          name: "测试 Provider",
          resolve: async () => {
            if (fake_state.hold_auth) {
              fake_state.auth_wait ??= new Promise<void>((resolve) => {
                fake_state.release_auth = () => {
                  fake_state.hold_auth = false;
                  fake_state.auth_wait = null;
                  fake_state.release_auth = null;
                  resolve();
                };
              });
              await fake_state.auth_wait;
            }
            return { auth: { headers: {} }, source: "测试 Provider" };
          },
        },
      },
      models: [model],
      api: fake_streams,
    }),
  );
  return {
    model,
    thinkingLevel: "off" as const,
    model_config,
  };
}

/** 按注册入口的参数位置传入会话绑定，允许用例切换请求协议。 */
function fake_model_registrar(api = "faux") {
  return (
    runtime: MutableModels,
    config: JsonRecord,
    _identity: unknown,
    _catalog: unknown,
    _providers: unknown,
    _auth: unknown,
    _acp: unknown,
    binding: AgentChatModelBinding | null = null,
  ) => register_fake_model(runtime, config, api, binding);
}

/** 根据上一步是否已收到工具回执，决定继续调用、重试或结束本轮。 */
function create_fake_response(context: TranscriptContext): FauxResponseStep {
  if (fake_state.length_responses_remaining > 0) {
    fake_state.length_responses_remaining--;
    return fauxAssistantMessage("废弃的恢复尝试", { stopReason: "length" });
  }
  if (fake_state.mode === "overflow" || fake_state.mode === "length") {
    const stop_reason = fake_state.mode === "overflow" ? "error" : "length";
    fake_state.mode = "success";
    return fauxAssistantMessage("废弃的恢复尝试", {
      stopReason: stop_reason,
      ...(stop_reason === "error" ? { errorMessage: "context_length_exceeded" } : {}),
    });
  }
  if (fake_state.mode === "pending") return async (_c, o) => await wait_gate("pending", o?.signal);
  const after_tool = context.messages.findLast((m) => m.role !== "system")?.role === "toolResult";
  if (fake_state.media_mode) {
    return after_tool
      ? fauxAssistantMessage("识别完成")
      : fauxAssistantMessage(
          fauxToolCall(
            "batch_llm_request",
            {
              model_usage: fake_state.batch_request_usage,
              request_file: "work/requests.json",
              ...(fake_state.thinking_downgrade === undefined
                ? {}
                : { thinking_downgrade: fake_state.thinking_downgrade }),
            },
            { id: "media" },
          ),
          { stopReason: "toolUse" },
        );
  }
  if (fake_state.batch_translation !== null) {
    const retry = after_tool && fake_state.batch_retries-- > 0;
    return after_tool && !retry
      ? fauxAssistantMessage("翻译完成")
      : fauxAssistantMessage(
          fauxToolCall(
            retry && fake_state.batch_request_on_retry
              ? "batch_llm_request"
              : "batch_item_translation",
            retry && fake_state.batch_request_on_retry
              ? { model_usage: "agent", request_file: "work/requests.json" }
              : fake_state.batch_translation,
            { id: "batch-translation" },
          ),
          { stopReason: "toolUse" },
        );
  }
  if (fake_state.mode === "tool_compaction") {
    return after_tool
      ? fauxAssistantMessage(
          JSON.stringify(context.messages).includes("压缩摘要") ? "压缩后完成" : "未压缩继续",
        )
      : fauxAssistantMessage(
          fauxToolCall("workspace_run", { script: FAKE_SCRIPT }, { id: "tool-compaction-query" }),
          { stopReason: "toolUse" },
        );
  }
  if (fake_state.respond) return fake_state.respond(context);
  if (after_tool) {
    if (fake_state.mode === "tools") return fauxAssistantMessage("查询完成");
    if (fake_state.mode === "tools_error")
      return fauxAssistantMessage("部分结果", {
        stopReason: "error",
        errorMessage: "request failed",
      });
    return fauxAssistantMessage([]);
  }
  switch (fake_state.mode) {
    case "error":
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "request failed" });
    case "retry":
      fake_state.mode = "success";
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "Selected model is at capacity",
      });
    case "thinking":
      return fauxAssistantMessage([
        { type: "thinking", thinking: "检查术语\n", thinkingSignature: "private-visible" },
        { type: "thinking", thinking: "    " },
        { type: "thinking", thinking: "逐项核对" },
        { type: "thinking", thinking: "", thinkingSignature: "private-redacted", redacted: true },
        fauxText(" \n "),
        fauxText("已完成"),
      ]);
    case "streaming":
      return fauxAssistantMessage("abcdefghijklmnopqrstuvwxabcdefghijklmnopqrstuvwx");
    case "write":
      return fauxAssistantMessage(fauxToolCall("workspace_apply", {}, { id: "write-1" }), {
        stopReason: "toolUse",
      });
    case "question":
      return fauxAssistantMessage(
        fauxToolCall(
          "ask_user",
          {
            prompt: "选择处理范围",
            options: [
              { id: "safe", label: "安全范围" },
              { id: "complete", label: "完整范围" },
            ],
          },
          { id: "question-1" },
        ),
        { stopReason: "toolUse" },
      );
    case "tool_only":
      return fauxAssistantMessage(
        fauxToolCall("workspace_run", { script: FAKE_SCRIPT }, { id: "tool-only" }),
        { stopReason: "toolUse" },
      );
    case "invalid_tool":
      return fauxAssistantMessage(
        fauxToolCall("workspace_run", { script: "" }, { id: "schema-invalid" }),
        { stopReason: "toolUse" },
      );
    case "tools":
    case "tools_error":
      return fauxAssistantMessage(
        [
          fauxText("准备查询"),
          fauxToolCall("workspace_run", { script: FAKE_SCRIPT }, { id: "tool-1" }),
        ],
        { stopReason: "toolUse" },
      );
    default:
      return fauxAssistantMessage("已完成");
  }
}

/** 提取最近一条用户消息的文本，避免把附图计入指令。 */
function read_last_user_text(context: TranscriptContext): string {
  const m = context.messages.findLast((c) => c.role === "user");
  if (m?.role !== "user") return "";
  return typeof m.content === "string"
    ? m.content
    : m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
}

/** 按预设次数模拟摘要失败，供压缩恢复用例控制下一次结果。 */
function create_summary_response(): AssistantMessage {
  if (fake_state.summary_failures_remaining > 0) {
    fake_state.summary_failures_remaining -= 1;
    return fauxAssistantMessage([], { stopReason: "error", errorMessage: "摘要生成失败" });
  }
  return fauxAssistantMessage("压缩摘要");
}

/** 分开控制取消信号与实际收尾，用于检查等待期间的运行占用。 */
function wait_gate(
  kind: "pending" | "summary",
  signal: AbortSignal | undefined,
): Promise<AssistantMessage> {
  return new Promise((resolve) => {
    let settled = false;
    const key = kind === "pending" ? "release_pending" : "release_summary";
    const release = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", on_abort);
      if (fake_state[key] === release) fake_state[key] = null;
      resolve(kind === "pending" ? fauxAssistantMessage("已完成") : create_summary_response());
    };
    const on_abort = () => {
      if (kind === "pending") fake_state.abort_count += 1;
      if (!fake_state.hold_idle) release();
    };
    fake_state[key] = release;
    if (signal?.aborted) on_abort();
    else signal?.addEventListener("abort", on_abort, { once: true });
  });
}

describe("AgentService", () => {
  const services: AgentService[] = [];
  const databases: Database[] = [];

  beforeEach(() => {
    Object.assign(fake_state, initial_state());
    agent_model_registrar.mockReset().mockImplementation(fake_model_registrar());
    skill_test_fixture.loader.mockReset().mockReturnValue(skill_test_fixture.skills);
    agent_resource_fixture.system_prompt_loader.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    fake_state.hold_idle = false;
    fake_state.release_auth?.();
    fake_state.release_tool_execution?.();
    fake_state.release_pending?.();
    fake_state.release_summary?.();
    await Promise.all(services.splice(0).map((s) => s.dispose()));
    for (const db of databases.splice(0)) db.close();
  });

  it("空对话只用内存身份、拒绝非法消息，首次并发写入共用工作区并在重置时清理", async () => {
    const { service, workspace } = await create_service();
    const before = service.get_snapshot();
    const db = databases.at(-1)!;
    const stored = () => db.prepare("SELECT value FROM meta WHERE key='active_chat'").get();
    await expect(service.read_snapshot(String(before.revision))).resolves.toBeNull();
    expect(await service.list_files()).toEqual({ chatId: before.chatId, files: [] });
    expect(() => service.read_upload("missing")).toThrowError(
      expect.objectContaining({ code: "file.not_found" }),
    );
    await expect(service.read_workspace_document("work/missing.md")).rejects.toMatchObject({
      code: "file.not_found",
    });
    await expect(
      service.input_command_status({ chatId: before.chatId, commandId: "absent" }),
    ).resolves.toMatchObject({ status: "unknown" });

    await service.reset();
    const chatId = service.get_snapshot().chatId;
    await expect(service.read_snapshot(String(before.revision))).resolves.toMatchObject({ chatId });
    expect(stored()).toBeUndefined();
    expect(workspace.activate_chat).not.toHaveBeenCalled();

    for (const bad of [{ message: "旧协议" }, { text: 1 }, { text: " \n " }]) {
      await expect(service.send_message(bad)).rejects.toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
    await Promise.all([
      service.upload_file("note.txt", new ReadableStream(), new AbortController().signal),
      service.input_command("send", { chatId, commandId: "first", text: "开始" }),
    ]);
    await wait_for_idle(service);
    expect(workspace.activate_chat).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ value: JSON.stringify(chatId) });
    await service.reset();
    expect(stored()).toBeUndefined();
  });

  it("输入命令并发、回包丢失、状态查询与修订重复请求满足幂等", async () => {
    const { service, skills } = await create_service();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = skills.refresh.bind(skills);
    vi.spyOn(skills, "refresh").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return refresh();
    });
    const req = { chatId: service.get_snapshot().chatId, commandId: "send-1", text: "一次输入" };
    const orig_send = service.send_message.bind(service);
    vi.spyOn(service, "send_message").mockImplementationOnce(async (...args) => {
      await orig_send(...args);
      throw new Error("reply lost");
    });
    const first = service.input_command("send", req);
    const dup = service.input_command("send", req);
    try {
      await entered.promise;
      expect(await service.input_command_status(req)).toMatchObject({ status: "pending" });
      await expect(service.input_command("send", { ...req, text: "冲突" })).rejects.toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    } finally {
      release.resolve();
    }
    await expect(first).rejects.toThrow("reply lost");
    await expect(dup).rejects.toThrow("reply lost");
    await wait_for_idle(service);

    expect(await service.input_command_status(req)).toMatchObject({ status: "accepted" });
    await expect(service.input_command("send", req)).resolves.toMatchObject({ status: "accepted" });
    expect(fake_state.prompts).toEqual(["一次输入"]);

    // 修订受理后的重复请求保留新入队内容且不重调模型。
    const user = service.get_snapshot().entries.find((e) => e.kind === "user_message")!;
    const rev_req = {
      chatId: req.chatId,
      commandId: "rev-1",
      entryId: user.id,
      message: { text: "修订" },
    };
    fake_state.mode = "pending";
    try {
      await service.input_command("revise", rev_req);
      await vi.waitFor(() => expect(fake_state.release_pending).not.toBeNull());
      await service.send_message({ text: "新排队" });
      const calls = fake_state.model_call_count;
      expect(await service.input_command("revise", rev_req)).toMatchObject({ status: "accepted" });
      expect(service.get_snapshot().inputQueue.items.map((i) => i.text)).toEqual(["新排队"]);
      expect(fake_state.model_call_count).toBe(calls);
    } finally {
      fake_state.mode = "success";
      fake_state.release_pending?.();
      await wait_for_idle(service);
    }
  });

  it("受理存储故障不留脏状态并允许原地重试，后台存储故障等待工具退出后释放租约并允许重开", async () => {
    const { service, runtime_gate } = await create_service();
    const req = { chatId: service.get_snapshot().chatId, commandId: "fault", text: "输入" };
    await service.upload_file("fixture.txt", new ReadableStream(), new AbortController().signal);
    const spy = vi
      .spyOn(SqliteStorage.prototype, "commit")
      .mockRejectedValueOnce(new Error("admission failed"));
    await expect(service.input_command("send", req)).rejects.toThrow();
    spy.mockRestore();
    expect(runtime_gate.get_snapshot().agent).toBe(false);
    expect(await service.input_command_status(req)).toMatchObject({ status: "unknown" });
    expect(fake_state.prompts).toEqual([]);
    const retried = await service.input_command("send", req);
    expect(retried).toMatchObject({ status: "accepted" });
    expect(retried.events?.at(-1)?.revision).toBe(retried.revision);
    await wait_for_idle(service);
    expect(fake_state.prompts).toEqual(["输入"]);

    // 后台存储故障等待真实工具退出后再释放租约，随后可正常重开。
    fake_state.mode = "tool_only";
    fake_state.hold_tool_execution = true;
    await service.send_message({ text: "执行工具" });
    await vi.waitFor(() => expect(fake_state.release_tool_execution).not.toBeNull());
    const bg_spy = vi
      .spyOn(SqliteStorage.prototype, "commit")
      .mockRejectedValueOnce(new Error("bg failed"));
    await expect(service.send_message({ text: "未提交" })).rejects.toThrow();
    bg_spy.mockRestore();
    await new Promise<void>((r) => setImmediate(r));
    expect(runtime_gate.get_snapshot().agent).toBe(true);
    fake_state.release_tool_execution?.();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().agent).toBe(false);
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
    ).toMatchObject({ text: "执行工具", status: "error" });
    fake_state.mode = "success";
    await service.send_message({ text: "重开" });
    await wait_for_idle(service);
    expect(fake_state.prompts).toEqual(["输入", "执行工具", "重开"]);
  });

  it("回合发布递增 revision、稳定 system prompt 与动态角色/指令，原样传递图片/批注/技能引用", async () => {
    const { service, publish, set_personality, set_instruction, set_search_model } =
      await create_service();
    const snap = service.get_snapshot();
    snap.skills[0]!.displayDescriptions["en-US"] = "污染";
    expect(service.get_snapshot().skills).toEqual(skill_test_fixture.snapshots);

    const rich = '比较 @image("uploads/a.png") @annotation("旧", "改") @skill("glossary-audit")';
    const ack = await service.send_message({ text: rich });
    const revs = publish.mock.calls.map(([, e]) => e["revision"]);
    expect(revs).toEqual(revs.map((_, i) => Number(revs[0]) + i));
    expect(ack).toMatchObject({ revision: revs.at(-1) });
    expect(ack.events?.map((event) => event.revision)).toEqual(revs);
    await wait_for_idle(service);

    const sys = fake_state.system_prompts.at(-1)!;
    expect(sys).not.toContain(UNATTENDED_PROMPT);
    expect(sys).toContain(agent_resource_fixture.system_prompt);
    expect(sys).toContain("<workspace_contract>");
    expect(sys).not.toContain("@lg/search"); // 默认未设置搜索模型时不暴露搜索接口
    expect(sys).toContain("<name>glossary-audit</name>");
    expect(sys).not.toContain("<name>corpus-search</name>");
    expect(sys).not.toContain("<location>");
    expect(sys).toContain(
      "<custom_personality>\ndefault-personality-fixture\n</custom_personality>",
    );
    expect(sys).not.toContain("<custom_instruction>");
    expect(fake_state.model_contexts.at(-1)?.findLast((m) => m.role === "user")).toMatchObject({
      content: [
        { type: "text", text: rich },
        { type: "image", data: Buffer.from("a").toString("base64"), mimeType: "image/webp" },
      ],
    });
    expect(service.get_snapshot().entries).toMatchObject([
      { kind: "user_message", text: rich, status: "success", endedAt: expect.any(Number) },
      { kind: "assistant_message", parts: [{ kind: "text", text: "已完成" }], status: "success" },
    ]);

    // 周期内系统基线保持固定，人设与自定义指令变化通过用户消息尾块增量覆盖。
    for (const [value, expected] of [
      ["custom-role", "<custom_personality>\ncustom-role\n</custom_personality>"],
      ["", "<custom_personality></custom_personality>"],
      [null, "<custom_personality>\ndefault-personality-fixture\n</custom_personality>"],
    ] as const) {
      set_personality(value);
      await service.send_message({ text: "续聊" });
      await wait_for_idle(service);
      expect(fake_state.system_prompts.at(-1)).toContain(
        "<custom_personality>\ndefault-personality-fixture\n</custom_personality>",
      );
      expect(fake_state.model_contexts.at(-1)?.findLast((m) => m.role === "user")).toMatchObject({
        content: [
          { type: "text", text: "续聊" },
          { type: "text", text: expected },
        ],
      });
    }

    set_instruction("禁止自动创建 lg-* 技能");
    await service.send_message({ text: "带自定义指令" });
    await wait_for_idle(service);
    expect(fake_state.system_prompts.at(-1)).not.toContain("<custom_instruction>");
    expect(fake_state.model_contexts.at(-1)?.findLast((m) => m.role === "user")).toMatchObject({
      content: [
        { type: "text", text: "带自定义指令" },
        {
          type: "text",
          text: "<custom_instruction>\n禁止自动创建 lg-* 技能\n</custom_instruction>",
        },
      ],
    });
    set_instruction("  ");
    await service.send_message({ text: "清空自定义指令" });
    await wait_for_idle(service);
    expect(fake_state.model_contexts.at(-1)?.findLast((m) => m.role === "user")).toMatchObject({
      content: [
        { type: "text", text: "清空自定义指令" },
        { type: "text", text: "<custom_instruction></custom_instruction>" },
      ],
    });

    // 会话中途配置有效搜索模型后，下一轮动态提示段热切换为可用态。
    set_search_model("exa", "exa-key");
    await service.send_message({ text: "启用搜索" });
    await wait_for_idle(service);
    expect(fake_state.system_prompts.at(-1)).toContain("@lg/search");
  });

  it("等待回答时禁止插队，回答后恢复原工具轮次", async () => {
    const { service } = await create_service();
    fake_state.mode = "question";
    await service.send_message({ text: "提问" });
    await vi.waitFor(() => expect(service.get_snapshot().pendingQuestion).not.toBeNull());
    expect(service.get_snapshot().inputQueue.canSendNow).toBe(false);
    await service.resolve_question({
      id: service.get_snapshot().pendingQuestion!.id,
      response: { kind: "option", optionId: "complete" },
    });
    await wait_for_idle(service);
    expect(read_tool_output(service, "question-1")).toEqual({
      outcome: "selected",
      optionId: "complete",
    });
    expect(service.get_snapshot().entries.filter((e) => e.kind === "user_message")).toHaveLength(1);
  });

  it("工作区 success/failure/stop 收尾后均刷新技能并释放租约，系统基线保持冻结", async () => {
    for (const outcome of ["success", "failure", "stop"] as const) {
      skill_test_fixture.loader.mockReturnValue(skill_test_fixture.skills);
      const f = await create_service();
      fake_state.mode = "tool_only";
      f.workspace.run.mockImplementationOnce(async (input) => {
        skill_test_fixture.loader.mockReturnValue([
          ...skill_test_fixture.skills,
          { ...skill_test_fixture.skills[0]!, name: "installed-skill" },
        ]);
        if (outcome === "success") {
          expect(await input.systemSkills?.read("personality")).toBe("default-personality-fixture");
          await input.systemSkills?.write("instruction", "脚本写入的规则");
        }
        if (outcome === "stop") void f.service.stop();
        if (outcome === "failure") {
          await input.systemSkills?.write("instruction", "失败前写入的规则");
          throw new Error("fail");
        }
        return { images: [], execution: workspace_execution({ items: [] }) };
      });
      await f.service.send_message({ text: "安装技能" });
      await wait_for_idle(f.service);
      expect(f.service.get_snapshot().skills.map((s) => s.name)).toContain("installed-skill");
      if (outcome !== "stop") {
        const installed = "<name>installed-skill</name>";
        const expected_instruction = outcome === "success" ? "脚本写入的规则" : "失败前写入的规则";
        expect(fake_state.system_prompts.at(-1)).not.toContain(installed);
        expect(fake_state.system_prompts.at(-1)).not.toContain(expected_instruction);
        const tool = fake_state.model_contexts
          .at(-1)
          ?.findLast((message) => message.role === "toolResult");
        // 成功时由工具回执交付技能与设定更新，失败时保留原错误，由下一条用户消息补齐。
        expect(JSON.stringify(tool?.content).includes(installed)).toBe(outcome === "success");
        expect(JSON.stringify(tool?.content).includes(expected_instruction)).toBe(
          outcome === "success",
        );
        fake_state.mode = "success";
        await f.service.send_message({ text: "继续" });
        await wait_for_idle(f.service);
        expect(fake_state.system_prompts.at(-1)).not.toContain(installed);
        const user = fake_state.model_contexts
          .at(-1)
          ?.findLast((message) => message.role === "user");
        expect(JSON.stringify(user?.content).includes(installed)).toBe(outcome === "failure");
        expect(JSON.stringify(user?.content).includes(expected_instruction)).toBe(
          outcome === "failure",
        );
      }
      expect(f.runtime_gate.get_snapshot().agent).toBe(false);
    }
  });

  it("流式思考与正文合并发布且不泄露签名，dispose 停止后续定时事件", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_state.mode = "thinking";
    fake_state.stream_token_size = 1;
    fake_state.stream_tokens_per_second = 10;

    await service.send_message({ text: "思考" });
    await vi.advanceTimersByTimeAsync(500);
    expect(service.get_snapshot().entries).toContainEqual(
      expect.objectContaining({ kind: "assistant_message", status: "running" }),
    );
    await vi.runAllTimersAsync();
    await wait_for_idle(service);
    const snapshot = service.get_snapshot();
    expect(snapshot.entries.at(-1)).toMatchObject({
      kind: "assistant_message",
      parts: [
        { kind: "thinking", text: "检查术语\n逐项核对" },
        { kind: "text", text: "已完成" },
      ],
      status: "success",
    });
    expect(JSON.stringify(snapshot)).not.toContain("private-visible");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("private-redacted");

    fake_state.mode = "streaming";
    fake_state.stream_tokens_per_second = 40;
    await service.send_message({ text: "流式" });
    await vi.advanceTimersByTimeAsync(25);
    const disposing = service.dispose();
    const count = publish.mock.calls.length;
    await vi.runAllTimersAsync();
    await disposing;
    expect(publish).toHaveBeenCalledTimes(count);
  });

  it("工具回合记录日志严重性、时序与导出提醒，doing 与 run_output 按生命周期更新与清空", async () => {
    const { service, workspace, publish, log_append } = await create_service();
    // 1. 纯工具调用不产生空 assistant，Schema 失败与 expected/warning 严重性分级正确。
    fake_state.mode = "tool_only";
    await service.send_message({ text: "纯工具" });
    await wait_for_idle(service);
    expect(service.get_snapshot().entries.map((e) => e.kind)).toEqual([
      "user_message",
      "tool_call",
    ]);

    fake_state.mode = "invalid_tool";
    await service.send_message({ text: "非法参数" });
    await wait_for_idle(service);
    for (const err of [
      new AgentToolError({ code: "test.controlled" }, new Error("已记录")),
      new AppError("model.provider_failed"),
    ]) {
      vi.spyOn(workspace, "run").mockRejectedValueOnce(err);
      fake_state.mode = "tool_only";
      await service.send_message({ text: "工具错误" });
      await wait_for_idle(service);
    }
    const ends = log_append.mock.calls
      .map(([p]) => p)
      .filter((p) => p.content.event === "tool_end" && p.content.status === "error");
    expect(ends.slice(-2)).toMatchObject([
      { level: "info", content: { output: { value: { code: "test.controlled" } } } },
      { level: "warning", content: { output: { value: { code: "model.provider_failed" } } } },
    ]);
    expect(ends.at(-2).error).toBeUndefined();

    // 2. doing 去重/跨错保留/清空，run_output 结算清空且不入历史，新运行清空上轮结果，成功后发布本轮导出状态。
    publish.mockClear();
    vi.spyOn(workspace, "run").mockImplementationOnce(
      async ({ doing, output, onFilesGenerated }) => {
        output!({ stdout: "步1\n", stderr: "", line: "步1" });
        await doing!("扫描");
        await doing!("扫描");
        onFilesGenerated?.();
        return { images: [], execution: workspace_execution() };
      },
    );
    fake_state.mode = "tools";
    await service.send_message({ text: "导出" });
    await wait_for_idle(service);
    expect(service.get_snapshot().doing).toBe("扫描");
    expect(change_calls(publish).filter(([, e]) => e.type === "doing")).toHaveLength(1);
    expect(
      change_calls(publish).flatMap(([, e]) =>
        e.type === "run_output" ? [Object.values(e.runOutput)] : [],
      ),
    ).toMatchObject([[{ stdout: "步1\n", line: "步1" }], []]);
    expect(JSON.stringify(service.get_snapshot().entries)).not.toContain("步1");
    const exported = service.get_snapshot();
    expect(exported.completedRound).toEqual({
      roundId: exported.entries.findLast((e) => e.kind === "user_message")!.id,
      exported: true,
    });

    publish.mockClear();
    vi.spyOn(workspace, "run").mockImplementationOnce(async ({ doing }) => {
      await doing!(null);
      return { images: [], execution: workspace_execution() };
    });
    fake_state.mode = "tool_only";
    await service.send_message({ text: "清空" });
    await wait_for_idle(service);
    const plain = service.get_snapshot();
    const plain_id = plain.entries.findLast((e) => e.kind === "user_message")!.id;
    expect(plain.doing).toBeNull();
    expect(
      change_calls(publish).flatMap(([, e]) =>
        e.type === "completed_round" ? [e.completedRound] : [],
      ),
    ).toEqual([null, { roundId: plain_id, exported: false }]);
  });

  it("流错误封口后 continue_chat 保留工具历史续跑，修订替换分支并支持离线修订最新 assistant", async () => {
    const { service, runtime_gate } = await create_service();
    fake_state.mode = "tools_error";
    await service.send_message({ text: "原任务" });
    await wait_for_idle(service);
    const start_at = runtime_gate.get_snapshot().lastAgentRoundStartedAt;
    const failed_tools = service
      .get_snapshot()
      .entries.filter((e) => e.kind === "tool_call")
      .map((e) => e.id);
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
    expect(service.get_snapshot().completedRound).toBeNull();

    fake_state.mode = "success";
    await service.continue_chat({});
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().lastAgentRoundStartedAt).toBe(start_at);
    expect(
      service
        .get_snapshot()
        .entries.filter((e) => e.kind === "tool_call")
        .map((e) => e.id),
    ).toEqual(failed_tools);
    expect(fake_state.model_contexts.at(-1)?.some((m) => m.role === "toolResult")).toBe(true);

    // 认证失效仍可修订最新 assistant，拒绝中间助手、空文本与过期目标。
    const assistants = service.get_snapshot().entries.filter((e) => e.kind === "assistant_message");
    const latest = assistants.at(-1)!;
    for (const req of [
      { entryId: assistants[0]!.id, message: { text: "越界" } },
      { entryId: latest.id, message: { text: "" } },
      { entryId: "stale", message: { text: "过期" } },
    ]) {
      await expect(service.revise_round(req)).rejects.toThrow(
        expect.objectContaining({ code: "request.validation_failed" }),
      );
    }
    agent_model_registrar.mockImplementationOnce(() => {
      throw new AppError("model.auth_required");
    });
    await service.revise_round({ entryId: latest.id, message: { text: "人工修订" } });
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({ parts: [{ text: "人工修订" }] });
    agent_model_registrar.mockReset().mockImplementation(fake_model_registrar());

    // 修改中间 user 保留前缀并丢弃后续轮次。
    await service.send_message({ text: "第二轮" });
    await wait_for_idle(service);
    await service.send_message({ text: "第三轮" });
    await wait_for_idle(service);
    const second = service
      .get_snapshot()
      .entries.find((e) => e.kind === "user_message" && e.text === "第二轮")!;
    await service.revise_round({ entryId: second.id, message: { text: "新第二轮" } });
    await wait_for_idle(service);
    expect(
      service
        .get_snapshot()
        .entries.filter((e) => e.kind === "user_message")
        .map((e) => e.text),
    ).toEqual(["原任务", "新第二轮"]);
    const ctx = JSON.stringify(fake_state.model_contexts.at(-1));
    expect(ctx).toContain("人工修订");
    expect(ctx).not.toContain("第三轮");
  });

  it("停止中断准备、鉴权、运行与工具执行并保留诊断，workspace_apply 期间拒绝停止与插队", async () => {
    const { service, workspace, skills, runtime_gate, diagnostics } = await create_service();

    // 1. 准备阶段与 preflight 鉴权期停止均不启动模型请求。
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(skills, "refresh").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const prep = expect(service.send_message({ text: "准备取消" })).rejects.toMatchObject({
      code: "runtime.cancelled",
    });
    await entered.promise;
    await service.stop();
    release.resolve();
    await prep;

    fake_state.hold_auth = true;
    await service.send_message({ text: "鉴权取消" });
    await vi.waitFor(() => expect(fake_state.release_auth).not.toBeNull());
    await service.stop();
    fake_state.release_auth?.();
    await wait_for_idle(service);
    expect(fake_state.model_call_count).toBe(0);

    // 2. 活动运行停止无错误诊断；停止期间真实脚本故障保留错误诊断。
    fake_state.mode = "pending";
    await service.send_message({ text: "运行停止" });
    await vi.waitFor(() => expect(fake_state.release_pending).not.toBeNull());
    await service.stop();
    await wait_for_idle(service);
    expect(diagnostics()).toEqual([]);

    const run_spy = vi.spyOn(workspace, "run").mockImplementationOnce(async (_s, signal) => {
      await once(signal, "abort");
      throw new Error("真实脚本故障");
    });
    fake_state.mode = "tool_only";
    await service.send_message({ text: "停止期脚本故障" });
    await vi.waitFor(() => expect(run_spy).toHaveBeenCalledOnce());
    await service.stop();
    await wait_for_idle(service);
    expect(diagnostics()).toMatchObject([
      {
        level: "error",
        content: { event: "tool_end", status: "stopped" },
        error: { message: "真实脚本故障" },
      },
    ]);

    // 3. workspace_apply 运行期间拒绝停止与插队，提交终帧成为唯一结果。
    fake_state.mode = "write";
    fake_state.hold_tool_execution = true;
    await service.send_message({ text: "原子写入" });
    await vi.waitFor(() => expect(fake_state.release_tool_execution).not.toBeNull());
    await expect(service.stop()).rejects.toThrow(expect.objectContaining({ code: "runtime.busy" }));
    await service.send_message({ text: "排后" });
    const qid = service.get_snapshot().inputQueue.items[0]!.id;
    await expect(service.send_queued_message({ id: qid })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await service.delete_queued_message({ id: qid });
    fake_state.release_tool_execution?.();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().agent).toBe(false));
    expect(service.get_snapshot().entries.findLast((e) => e.kind === "tool_call")).toMatchObject({
      toolName: "workspace_apply",
      status: "success",
    });
  });

  it("预检失败保留快照，ACP 成功后保活，失败清理在途请求，切换模型释放会话", async () => {
    const acp = new AcpService(
      () => skill_test_fixture.app_root,
      () => "test",
      { resolveProxy: async () => "DIRECT" },
    );
    const close_session = vi.spyOn(acp.streams, "close_session");
    const { service } = await create_service({ acp });

    agent_model_registrar.mockImplementationOnce(() => {
      throw new AppError("model.auth_required");
    });
    await expect(service.send_message({ text: "首轮失败" })).rejects.toThrow();
    expect(service.get_snapshot().entries).toEqual([]);

    agent_model_registrar.mockImplementationOnce(fake_model_registrar("antigravity-acp"));
    await service.send_message({ text: "ACP轮" });
    await wait_for_idle(service);
    expect(close_session).not.toHaveBeenCalled();

    fake_state.mode = "error";
    agent_model_registrar.mockImplementationOnce(fake_model_registrar("antigravity-acp"));
    await service.send_message({ text: "ACP失败轮" });
    await wait_for_idle(service);
    expect(close_session).toHaveBeenCalledWith(service.get_snapshot().chatId, true);
    fake_state.mode = "success";

    await service.select_model({ entry_id: "next" });
    const before = service.get_snapshot();
    agent_model_registrar.mockImplementationOnce(() => {
      throw new AppError("model.auth_required");
    });
    await expect(service.send_message({ text: "换模鉴权失败" })).rejects.toThrow();
    expect(service.get_snapshot()).toEqual(before);

    await service.send_message({ text: "离开ACP" });
    await wait_for_idle(service);
    expect(close_session).toHaveBeenCalledWith(before.chatId);
  });

  it("容量不足时保留重试警告，退避期间停止不会再次发起请求", async () => {
    vi.useFakeTimers();
    const retry_ctx = await create_service();
    const calls_before = fake_state.model_call_count;
    fake_state.mode = "retry";
    await retry_ctx.service.send_message({ text: "自动重试" });
    await vi.runAllTimersAsync();
    await wait_for_idle(retry_ctx.service);
    expect(fake_state.model_call_count - calls_before).toBe(2);
    const warning = { level: "warning", content: { event: "model_request", retryable: true } };
    expect(retry_ctx.diagnostics()).toMatchObject([warning]);

    fake_state.mode = "retry";
    await retry_ctx.service.send_message({ text: "取消重试" });
    await vi.advanceTimersByTimeAsync(0);
    const mid = fake_state.model_call_count;
    await retry_ctx.service.stop();
    await vi.runAllTimersAsync();
    await wait_for_idle(retry_ctx.service);
    expect(fake_state.model_call_count).toBe(mid);
    expect(retry_ctx.diagnostics()).toMatchObject([warning, warning]);
  });

  it("手动压缩覆盖拒绝边界、停止、失败重试与成功更新可用性", async () => {
    const { service, runtime_gate, diagnostics } = await create_service();
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await service.send_message({ text: "短历史" });
    await wait_for_idle(service);
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );

    fake_state.mode = "pending";
    await service.send_message({ text: "运行中" });
    await vi.waitFor(() => expect(service.get_snapshot().state).toBe("running"));
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await service.stop();
    await wait_for_idle(service);
    fake_state.mode = "success";

    await prepare_history(service);
    const before = service.get_snapshot();
    expect(before.context.compactable).toBe(true);

    // 停止手动压缩。
    fake_state.hold_next_summary = true;
    await service.compact_context();
    await vi.waitFor(() => expect(fake_state.release_summary).not.toBeNull());
    await service.stop();
    fake_state.release_summary?.();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().agent).toBe(false);
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({
      kind: "context_compaction",
      status: "stopped",
    });
    expect(diagnostics()).toEqual([]);

    // 失败释放租约且可重试成功。
    fake_state.summary_failures_remaining = 100;
    await service.compact_context();
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "error",
      }),
    );
    expect(runtime_gate.get_snapshot().agent).toBe(false);
    fake_state.summary_failures_remaining = 0;
    await service.compact_context();
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "success",
      }),
    );
    expect(service.get_snapshot().context.compactable).toBe(false);
    expect(service.get_snapshot().context.tokens!).toBeLessThan(before.context.tokens!);
  });

  it("动态缩小容量、长工具结果触发阈值压缩并保留调用配对，溢出恢复支持插队取消与失败自动出队", async () => {
    // 1. 达到 max_tokens 预算时不触发截断补救；动态缩小容量与长工具结果触发阈值压缩并保持配对。
    const f1 = await create_service();
    fake_state.max_tokens = 1;
    fake_state.mode = "length";
    await f1.service.send_message({ text: "达预算" });
    await wait_for_idle(f1.service);
    expect(fake_state.request_kinds).toEqual(["model"]);

    fake_state.max_tokens = 32_000;
    fake_state.mode = "success";
    await prepare_long_tool_history(f1.service, f1.read_items);
    fake_state.mode = "tool_compaction";
    await f1.service.send_message({ text: "长工具" });
    await wait_for_idle(f1.service);
    expect(f1.service.get_snapshot().entries).toContainEqual(
      expect.objectContaining({
        kind: "assistant_message",
        parts: [{ kind: "text", text: "压缩后完成" }],
      }),
    );
    const resumed = fake_state.model_contexts.at(-1) ?? [];
    const call_i = resumed.findIndex(
      (m) => m.role === "assistant" && JSON.stringify(m.content).includes("tool-compaction-query"),
    );
    const res_i = resumed.findIndex(
      (m) => m.role === "toolResult" && m.toolCallId === "tool-compaction-query",
    );
    expect(call_i).toBeGreaterThanOrEqual(0);
    expect(res_i).toBeGreaterThan(call_i);

    // 2. 溢出恢复失败自动出队，插队取消挂起的恢复摘要且不重放废弃响应。
    const f2 = await create_service();
    fake_state.context_window = 288_000;
    fake_state.mode = "success";
    await prepare_history(f2.service);
    fake_state.mode = "overflow";
    fake_state.hold_next_summary = true;
    fake_state.summary_failures_remaining = 1;
    await f2.service.send_message({ text: "恢复失败" });
    await vi.waitFor(() => expect(fake_state.release_summary).not.toBeNull());
    await f2.service.send_message({ text: "队首接续" });
    fake_state.release_summary?.();
    await wait_for_idle(f2.service);
    expect(
      f2.service
        .get_snapshot()
        .entries.filter((e) => e.kind === "user_message")
        .slice(-2),
    ).toMatchObject([
      { text: "恢复失败", status: "error" },
      { text: "队首接续", status: "success" },
    ]);

    fake_state.mode = "length";
    fake_state.hold_next_summary = true;
    await f2.service.send_message({ text: "触发截断" });
    await vi.waitFor(() => expect(fake_state.release_summary).not.toBeNull());
    await f2.service.send_message({ text: "插队改向" });
    const qid = f2.service.get_snapshot().inputQueue.items[0]!.id;
    await f2.service.send_queued_message({ id: qid });
    await wait_for_idle(f2.service);
    expect(f2.service.get_snapshot().entries).toContainEqual(
      expect.objectContaining({ kind: "context_compaction", status: "stopped" }),
    );
    expect(JSON.stringify(fake_state.model_contexts.at(-1))).not.toContain("废弃的恢复尝试");
  });

  it("并发发送拒绝，运行中去重 FIFO 采用新模型，停止暂停队列且支持空 continue，插队取消活动工具", async () => {
    const { service, workspace, select_agent_model, runtime_gate } = await create_service();
    fake_state.mode = "pending";
    const first = service.send_message({ text: "一" });
    await expect(service.send_message({ text: "冲突" })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await first;

    const dup = { chatId: service.get_snapshot().chatId, commandId: "q-dup", text: "二" };
    await Promise.all([service.input_command("send", dup), service.input_command("send", dup)]);
    await service.send_message({ text: "三" });
    await vi.waitFor(() => expect(fake_state.release_pending).not.toBeNull());
    // 全局切换模型不影响已产生对话的工程；仅本工程显式切换在下一轮生效。
    select_agent_model("next");
    await service.select_model({ entry_id: "next" });
    fake_state.mode = "success";
    fake_state.release_pending?.();
    await wait_for_idle(service);
    expect(fake_state.model_ids).toEqual(["test-model", "next-model", "next-model"]);
    expect(fake_state.prompts.slice(-3)).toEqual(["一", "二", "三"]);

    // 停止暂停队列，拒绝越过队首，空 continue 恢复。
    fake_state.mode = "pending";
    await service.send_message({ text: "四" });
    await service.send_message({ text: "五" });
    await vi.waitFor(() => expect(fake_state.release_pending).not.toBeNull());
    await service.stop();
    await wait_for_idle(service);
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().agent).toBe(false));
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ text: "五" }],
    });
    await expect(service.send_message({ text: "越界" })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    fake_state.mode = "success";
    await service.continue_chat({});
    await wait_for_idle(service);
    expect(service.get_snapshot().inputQueue.items).toEqual([]);

    // 插队立即取消活动工具并在同一租约内优先发送选中消息。
    const stopped = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tool = vi.spyOn(workspace, "run").mockImplementationOnce(async (_s, signal) => {
      await once(signal, "abort");
      stopped.resolve();
      await release.promise;
      throw signal.reason;
    });
    fake_state.mode = "tool_only";
    await service.send_message({ text: "长工具" });
    await vi.waitFor(() => expect(tool).toHaveBeenCalledOnce());
    await service.send_message({ text: "普通排队" });
    await service.send_message({ text: "插队消息" });
    const selected = service.get_snapshot().inputQueue.items[1]!;
    const occupancy: boolean[] = [];
    runtime_gate.subscribe(({ agent }) => occupancy.push(agent));
    const cmd = { chatId: service.get_snapshot().chatId, commandId: "int-1", id: selected.id };
    const sending = service.input_command("queue_send", cmd);
    try {
      await stopped.promise;
      expect(runtime_gate.get_snapshot().agent).toBe(true);
    } finally {
      fake_state.mode = "success";
      release.resolve();
      await expect(sending).resolves.toMatchObject({ status: "accepted" });
    }
    await wait_for_idle(service);
    expect(occupancy.at(-1)).toBe(false);
    expect(occupancy.slice(0, -1)).not.toContain(false);
    expect(fake_state.prompts.slice(-3)).toEqual(["长工具", "插队消息", "普通排队"]);
  });

  it("队列预检/图片准备失败暂停后续，轮次失败自动接续，自动出队期停止无诊断", async () => {
    // 1. 图片解码失败不阻断入队/修改，出队与修订失败保留队列与历史。
    const prepare = vi.fn(async () => {
      throw new Error("decode failed");
    });
    const f1 = await create_service({ prepare });
    fake_state.mode = "pending";
    await f1.service.send_message({ text: "首轮" });
    const img_msg = { text: '图 @image("uploads/bad.png")' };
    await f1.service.send_message(img_msg);
    const id = f1.service.get_snapshot().inputQueue.items[0]!.id;
    await f1.service.update_queued_message({ id, message: img_msg });
    expect(prepare).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f1.service.get_snapshot().inputQueue.canSendNow).toBe(true));
    await expect(f1.service.send_queued_message({ id })).rejects.toThrow("decode failed");
    await wait_for_idle(f1.service);
    expect(f1.service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ id, status: "queued" }],
    });

    // 2. 自动出队图片准备期 stop 无诊断并释放租约。
    const slow_prepare = vi.fn(async (_bytes: Uint8Array, signal?: AbortSignal) => {
      await once(signal!, "abort");
      throw signal!.reason;
    });
    const f2 = await create_service({ prepare: slow_prepare });
    fake_state.mode = "pending";
    await f2.service.send_message({ text: "首轮" });
    await f2.service.send_message({ text: '图 @image("uploads/p.png")' });
    await vi.waitFor(() => expect(fake_state.release_pending).not.toBeNull());
    fake_state.mode = "success";
    fake_state.release_pending?.();
    await vi.waitFor(() => expect(slow_prepare).toHaveBeenCalledOnce());
    await f2.service.stop();
    await vi.waitFor(() => expect(f2.runtime_gate.get_snapshot().agent).toBe(false));
    expect(f2.diagnostics()).toEqual([]);

    // 3. 轮次失败自动接续队首，接续再失败则暂停保留剩余队列。
    const f3 = await create_service();
    fake_state.mode = "tools_error";
    fake_state.hold_tool_execution = true;
    await f3.service.send_message({ text: "一" });
    await vi.waitFor(() => expect(fake_state.release_tool_execution).not.toBeNull());
    await f3.service.send_message({ text: "二" });
    await f3.service.send_message({ text: "三" });
    fake_state.hold_tool_execution = false;
    fake_state.release_tool_execution?.();
    await wait_for_idle(f3.service);
    expect(f3.service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ text: "三" }],
    });
    fake_state.mode = "success";
    await f3.service.continue_chat({});
    await wait_for_idle(f3.service);
    expect(
      f3.service
        .get_snapshot()
        .entries.filter((e) => e.kind === "user_message")
        .map((e) => [e.text, e.status]),
    ).toEqual([
      ["一", "error"],
      ["二", "error"],
      ["三", "success"],
    ]);
  });

  it("批量工具按用途与降级策略选模，用户停止后同轮禁止重启、下轮恢复", async () => {
    const batch_req = vi
      .fn<import("../batch-request/batch-request-service").BatchRequestService["run"]>()
      .mockResolvedValue({
        run_id: "r",
        status: "done",
        total: 1,
        succeeded: 1,
        failed: 0,
        unfinished: 0,
        usage: null,
        result_file: "result.json",
      });
    const batch_tr = vi.fn<
      import("../batch-translation/batch-translation-service").BatchTranslationService["run_under_agent"]
    >(async () => ({ run_id: "tr", status: "done", progress: null }));
    const f = await create_service({
      batch_requests: { run: batch_req },
      batch_translation: { run_under_agent: batch_tr },
      catalog: next_model_catalog,
    });

    // `batch_llm_request` 默认沿用思考等级，显式降级可取 `OFF`，音视频模型独立选择。
    fake_state.media_mode = true;
    f.select_agent_model("next");
    await f.service.send_message({ text: "保留" });
    await wait_for_idle(f.service);
    expect(batch_req.mock.calls[0]![3].model).toMatchObject({
      id: "next",
      thinking: { level: "HIGH" },
    });
    fake_state.thinking_downgrade = true;
    await f.service.send_message({ text: "降级" });
    await wait_for_idle(f.service);
    expect(batch_req.mock.calls[1]![3].model).toMatchObject({ thinking: { level: "OFF" } });
    fake_state.thinking_downgrade = undefined;
    f.select_media_model("media");
    await f.service.send_message({ text: "媒体" });
    await wait_for_idle(f.service);
    expect(batch_req.mock.calls[2]![3].model).toMatchObject({
      id: "media",
      model_id: "media-model",
    });
    // `batch_llm_request` 选用 `batch_translation` 且命中专用纯文本译模时自动回退主控并按主控降级。
    fake_state.batch_request_usage = "batch_translation";
    fake_state.thinking_downgrade = true;
    f.select_batch_translation_model("sakura-1");
    await f.service.send_message({ text: "翻译子模型专用回退" });
    await wait_for_idle(f.service);
    expect(batch_req.mock.calls[3]![3].model).toMatchObject({
      id: "next",
      model_id: "next-model",
      thinking: { level: "OFF" },
    });
    fake_state.batch_request_usage = "media";
    fake_state.thinking_downgrade = undefined;
    f.select_batch_translation_model(null);

    // `batch_item_translation` 跟随主控时默认降级，切换到固定模型后采用其保存值。
    fake_state.media_mode = false;
    fake_state.batch_translation = { item_statuses: ["NONE"] };
    await f.service.send_message({ text: "跟随翻译" });
    await wait_for_idle(f.service);
    expect(batch_tr.mock.calls[0]?.[2]).toMatchObject({ id: "next", thinking: { level: "OFF" } });
    f.select_batch_translation_model("active");
    fake_state.batch_translation = { targets_file: "work/targets.json", item_statuses: ["NONE"] };
    await f.service.send_message({ text: "固定翻译" });
    await wait_for_idle(f.service);
    expect(f.workspace.read_translation_targets).toHaveBeenCalledWith(
      "work/targets.json",
      expect.any(AbortSignal),
    );
    expect(batch_tr.mock.calls[1]?.[2]).toMatchObject({ id: "active", model_id: "test-model" });
    expect(batch_tr.mock.calls[1]?.[3]).toEqual({
      targets: { target_language: "ZH", items: [{ item_id: 1, fp: "fp-1" }] },
      item_statuses: ["NONE"],
    });

    // 取消时清单可能已读完，迟到的读取结果不能再启动批译。
    batch_tr.mockClear();
    fake_state.hold_tool_execution = true;
    await f.service.send_message({ text: "取消读取中的清单" });
    await vi.waitFor(() => expect(fake_state.release_tool_execution).not.toBeNull());
    await f.service.stop();
    fake_state.release_tool_execution?.();
    await wait_for_idle(f.service);
    expect(batch_tr).not.toHaveBeenCalled();

    // 用户停止（含收尾异常）后同轮禁止再调批量工具，下一用户轮次恢复。
    for (const [cleanup_failed, switch_tool] of [
      [false, false],
      [true, true],
    ] as const) {
      fake_state.batch_translation = { item_statuses: ["NONE"] };
      fake_state.batch_retries = 2;
      fake_state.batch_request_on_retry = switch_tool;
      const run = vi.fn(async () => {
        const res = {
          run_id: "tr",
          status: cleanup_failed ? ("error" as const) : ("stopped" as const),
          stop_source: "user" as const,
          progress: {
            unit: "item" as const,
            start_time: 0,
            time: 0,
            total: 2,
            succeeded: 1,
            failed: 0,
            input_tokens: 0,
            reasoning_tokens: 0,
            output_tokens: 0,
            usage_complete: false,
          },
        };
        if (cleanup_failed) throw new BatchTaskCompletionError(res, new Error("cleanup failed"));
        return res;
      });
      const s = await create_service({ batch_translation: { run_under_agent: run } });
      await s.service.send_message({ text: "翻译" });
      await wait_for_idle(s.service);
      expect(run).toHaveBeenCalledTimes(1);
      const outputs = s.service
        .get_snapshot()
        .entries.flatMap((e) =>
          e.kind === "tool_call" && e.id.endsWith(":batch-translation") && e.output
            ? [JSON.parse(e.output[0]!) as JsonRecord]
            : [],
        );
      const code = switch_tool ? "batch_task.stopped" : "batch_translation.stopped";
      expect(outputs.slice(1)).toEqual([
        { code, stop_source: "user" },
        { code, stop_source: "user" },
      ]);
      await s.service.send_message({ text: "继续翻译" });
      await wait_for_idle(s.service);
      expect(run).toHaveBeenCalledTimes(2);
    }
  });

  it("空对话跟随全局模型，产生对话后独立绑定模型与思考等级，重置后恢复跟随", async () => {
    const { service, select_agent_model } = await create_service({
      catalog: next_model_catalog,
    });
    expect(service.get_snapshot().model).toBeNull();
    // 空对话尚无对话记录，拒绝走会话级切模入口。
    await expect(service.select_model({ entry_id: "next" })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );

    // 首轮发送后固化当时模型与思考等级；外部全局切模不影响后续轮次。
    await service.send_message({ text: "第一轮" });
    await wait_for_idle(service);
    expect(service.get_snapshot().model).toEqual({ id: "active", thinkingLevel: "OFF" });

    select_agent_model("next");
    await service.send_message({ text: "第二轮" });
    await wait_for_idle(service);
    expect(fake_state.model_ids).toEqual(["test-model", "test-model"]);

    // 仅本工程显式切模才更新会话绑定（含独立思考等级），且不改写全局默认。
    await service.select_model({ entry_id: "next", thinking_level: "OFF" });
    expect(service.get_snapshot().model).toEqual({ id: "next", thinkingLevel: "OFF" });
    await service.send_message({ text: "第三轮" });
    await wait_for_idle(service);
    expect(fake_state.model_ids).toEqual(["test-model", "test-model", "next-model"]);

    // 重置对话清空绑定，恢复跟随全局默认。
    await service.reset();
    expect(service.get_snapshot().model).toBeNull();
    select_agent_model("active");
    await service.send_message({ text: "重置后首轮" });
    await wait_for_idle(service);
    expect(fake_state.model_ids.at(-1)).toBe("test-model");
    expect(service.get_snapshot().model).toEqual({ id: "active", thinkingLevel: "OFF" });
  });

  it("无人值守时自动回答工具提问，等待轮次释放并区分后续请求失败", async () => {
    const { service } = await create_service({ unattended: true });
    const { signal } = new AbortController();
    fake_state.mode = "question";
    await expect(service.run_unattended("翻译", signal)).resolves.toMatchObject({
      status: "success",
    });
    expect(service.get_snapshot().state).toBe("idle");
    expect(read_tool_output(service, "question-1")).toEqual({
      outcome: "selected",
      optionId: "safe",
    });
    expect(fake_state.system_prompts.at(-1)).toContain(UNATTENDED_PROMPT);
    fake_state.mode = "error";
    await expect(service.run_unattended("重试", signal)).resolves.toMatchObject({
      status: "error",
      error: expect.any(Error),
    });
  });

  it("进程中断会取消在途请求并等待运行释放", async () => {
    const { service } = await create_service({ unattended: true });
    const controller = new AbortController();
    fake_state.mode = "pending";
    const pending = service.run_unattended("翻译", controller.signal);
    await vi.waitFor(() => expect(fake_state.release_pending).toBeTypeOf("function"));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: "stopped" });
    expect(service.get_snapshot().state).toBe("idle");
  });

  it("运行中切模只影响下一轮，子代理独立测速并保存本轮绑定", async () => {
    const { service, publish } = await create_service({ catalog: next_model_catalog });
    await service.send_message({ text: "初始化对话" });
    await wait_for_idle(service);

    // 挂起主控工具，在委派前切换下一轮模型。
    fake_state.hold_tool_execution = true;
    fake_state.stream_token_size = 4;
    fake_state.stream_tokens_per_second = 500;
    fake_state.respond = (context) => {
      if (read_last_user_text(context) === "核对")
        return fauxAssistantMessage("核对完成".repeat(20));
      const result = context.messages.findLast((m) => m.role === "toolResult");
      if (result?.toolName === "subagent") return fauxAssistantMessage("汇总");
      const next = result
        ? fauxToolCall("subagent", { prompts: ["核对"] })
        : fauxToolCall("workspace_run", { script: FAKE_SCRIPT });
      return fauxAssistantMessage(next, { stopReason: "toolUse" });
    };
    publish.mockClear();
    await service.send_message({ text: "派发" });
    await vi.waitFor(() => expect(fake_state.release_tool_execution).toBeTypeOf("function"));
    await service.select_model({ entry_id: "next", thinking_level: "HIGH" });
    fake_state.release_tool_execution!();
    await wait_for_idle(service);

    const main = service.get_snapshot();
    expect(main.model).toEqual({ id: "next", thinkingLevel: "HIGH" });
    const { id } = main.subagents[0]!;
    const child = await service.read_subagent_snapshot(id);
    expect(child.model).toEqual({ id: "active", thinkingLevel: "OFF" });
    expect(child.tokenSpeed).toBeNull();
    expect(child.entries[0]).toMatchObject({
      status: "success",
      averageTokensPerSecond: expect.any(Number),
    });

    const roundId = child.entries[0]!.id;
    const changes = change_calls(publish).map(([, change]) => change);
    expect(
      changes.some(
        (c) =>
          c.type === "subagent_metrics" &&
          c.subagentId === id &&
          c.metrics.tokenSpeed?.roundId === roundId,
      ),
    ).toBe(true);
    expect(changes.some((c) => c.type === "token_speed" && c.tokenSpeed?.roundId === roundId)).toBe(
      false,
    );
  });

  it("单项失败后空闲角色继续接单，其他任务仍在运行，回执按输入顺序返回", async () => {
    const { service, workspace } = await create_service();
    const prompts = Array.from(
      { length: AGENT_SUBAGENT_MAX_CONCURRENCY + 1 },
      (_, i) => "任务" + i,
    );
    // 仅让首项建目录失败，其余角色挂起，验证队尾无需等待整批结束。
    const first = Promise.withResolvers<string>();
    const rest = Promise.withResolvers<string>();
    const mkdir = workspace.ensure_subagent_directory;
    mkdir.mockImplementationOnce(() => first.promise).mockImplementation(() => rest.promise);
    fake_state.respond = (context) => {
      const task = read_last_user_text(context);
      if (task !== "派发") return fauxAssistantMessage(task);
      if (context.messages.some((m) => m.role === "toolResult"))
        return fauxAssistantMessage("汇总");
      return fauxAssistantMessage(fauxToolCall("subagent", { prompts }), { stopReason: "toolUse" });
    };
    await service.send_message({ text: "派发" });
    try {
      await vi.waitFor(() => expect(mkdir).toHaveBeenCalledTimes(AGENT_SUBAGENT_MAX_CONCURRENCY));
      first.reject(new Error("mkdir EACCES"));
      await vi.waitFor(() => expect(mkdir).toHaveBeenCalledTimes(prompts.length));
    } finally {
      rest.resolve("/virtual/ws");
    }
    await wait_for_idle(service);
    const result = fake_state.model_contexts.at(-1)!.find((m) => m.role === "toolResult")!;
    const { results } = JSON.parse(result.content.find((p) => p.type === "text")!.text) as {
      results: { agent: string }[];
    };
    expect(results).toMatchObject([
      { status: "failed", error: "mkdir EACCES" },
      ...prompts.slice(1).map((result) => ({ status: "completed", result })),
    ]);
    expect(new Set(results.slice(1).map((item) => item.agent)).size).toBe(
      AGENT_SUBAGENT_MAX_CONCURRENCY,
    );
    expect(results.at(-1)!.agent).toBe(results[0]!.agent);
  });

  it("并发子代理隔离脚本权限与输出，停止时保留同批已完成的结果", async () => {
    const { service, workspace } = await create_service();
    const slow = Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY }, (_, i) => "慢任务" + i);
    const prompts = ["快任务", ...slow, "待启动"];
    fake_state.respond = (context) => {
      const task = read_last_user_text(context);
      if (task === "快任务" || context.messages.some((m) => m.role === "toolResult"))
        return fauxAssistantMessage("完成");
      const next =
        task === "派发"
          ? fauxToolCall("subagent", { prompts })
          : fauxToolCall("workspace_run", { script: task });
      return fauxAssistantMessage(next, { stopReason: "toolUse" });
    };
    workspace.run.mockImplementation(async ({ script, output }, signal) => {
      output?.({ stdout: script, stderr: "", line: script });
      await once(signal, "abort");
      throw signal.reason;
    });
    await service.send_message({ text: "派发" });
    // 快任务的角色已被复用，旧结果只保留在时间线，侧栏展示当前运行的任务。
    const snapshot = await vi.waitFor(() => {
      const current = service.get_snapshot();
      expect(current.entries.filter((e) => e.kind === "tool_call").map((e) => e.status)).toEqual([
        "success",
        ...slow.map(() => "running"),
      ]);
      expect(new Set(Object.values(current.runOutput).map((o) => o.line))).toEqual(new Set(slow));
      return current;
    });
    const dirs = new Set<string>();
    for (const [request] of workspace.run.mock.calls) {
      dirs.add(request.subagent!.workDir);
      expect(request.doing).toBeUndefined();
      expect(request.onFilesGenerated).toBeUndefined();
    }
    expect(dirs.size).toBe(slow.length);
    for (const sub of snapshot.subagents.filter((s) => s.status === "running")) {
      const child = await service.read_subagent_snapshot(sub.id);
      const tool = child.entries.find((e) => e.kind === "tool_call")!;
      const output = snapshot.runOutput[tool.id]!;
      expect(tool.input).toContain(output.line);
      expect(sub.activity).toContain(output.line);
    }
    await service.stop();
    await wait_for_idle(service);
    const stopped = service.get_snapshot();
    expect(stopped.runOutput).toEqual({});
    expect(workspace.ensure_subagent_directory).toHaveBeenCalledTimes(prompts.length - 1);
    const rows = stopped.entries.filter((e) => e.kind === "tool_call");
    expect(rows.map((e) => e.status)).toEqual(["success", ...slow.map(() => "stopped")]);
    for (const row of rows) {
      const child = await service.read_subagent_snapshot(row.subagent!.id);
      expect(child.entries[0]).toMatchObject({ status: row.status, endedAt: expect.any(Number) });
    }
  });

  it.each([
    { concurrency_limit: 2, expected: 2 },
    { concurrency_limit: 8, expected: AGENT_SUBAGENT_MAX_CONCURRENCY },
  ])(
    "子代理并发槽数遵循模型并发设置 $concurrency_limit 并受角色池上限约束",
    async ({ concurrency_limit, expected }) => {
      const { service, workspace } = await create_service({ concurrency_limit });
      const prompts = Array.from(
        { length: AGENT_SUBAGENT_MAX_CONCURRENCY + 1 },
        (_, i) => "任务" + i,
      );
      const gate = Promise.withResolvers<string>(); // 挂起首波建目录，校验实际启动的并发槽数
      const mkdir = workspace.ensure_subagent_directory;
      mkdir.mockImplementation(() => gate.promise);
      fake_state.respond = (context) => {
        const task = read_last_user_text(context);
        if (task !== "派发") return fauxAssistantMessage(task);
        if (context.messages.some((m) => m.role === "toolResult"))
          return fauxAssistantMessage("汇总");
        return fauxAssistantMessage(fauxToolCall("subagent", { prompts }), {
          stopReason: "toolUse",
        });
      };
      await service.send_message({ text: "派发" });
      try {
        await vi.waitFor(() => expect(mkdir).toHaveBeenCalledTimes(expected));
      } finally {
        gate.resolve("/virtual/ws");
      }
      await wait_for_idle(service);
      const result = fake_state.model_contexts.at(-1)!.find((m) => m.role === "toolResult")!;
      const { results } = JSON.parse(result.content.find((p) => p.type === "text")!.text) as {
        results: { agent: string }[];
      };
      expect(results).toMatchObject(prompts.map((text) => ({ status: "completed", result: text })));
      expect(new Set(results.map((item) => item.agent)).size).toBe(expected);
    },
  );

  it("整批子代理超 32 KiB 时收窄内联并补写 result.md，且保留单只已落盘的完整全文", async () => {
    const temp_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-subagent-batch-"));
    onTestFinished(() => fs.rmSync(temp_root, { recursive: true, force: true }));
    const { service, workspace } = await create_service();
    workspace.root_path = temp_root;
    workspace.ensure_subagent_directory.mockImplementation(async (workDir: string) => {
      const abs = path.join(temp_root, workDir);
      fs.mkdirSync(abs, { recursive: true });
      return abs;
    });

    // 任务 0 超过单只 16 KiB 阈值（先落盘完整 24 KiB），任务 1-3 各约 12 KiB（整批超 32 KiB）。
    const oversized_single = "甲".repeat(Math.ceil((AGENT_SUBAGENT_RESULT_MAX_BYTES * 1.5) / 3));
    const medium_body = (tag: string) => tag.repeat(4000);
    const prompts = ["单只超限", "中号一", "中号二", "中号三"];
    fake_state.respond = (context) => {
      const task = read_last_user_text(context);
      if (task === "单只超限") return fauxAssistantMessage(oversized_single);
      if (task === "中号一") return fauxAssistantMessage(medium_body("乙"));
      if (task === "中号二") return fauxAssistantMessage(medium_body("丙"));
      if (task === "中号三") return fauxAssistantMessage(medium_body("丁"));
      if (context.messages.some((m) => m.role === "toolResult"))
        return fauxAssistantMessage("汇总");
      return fauxAssistantMessage(fauxToolCall("subagent", { prompts }), { stopReason: "toolUse" });
    };

    await service.send_message({ text: "派发整批" });
    await wait_for_idle(service);

    const tool_result = fake_state.model_contexts.at(-1)!.find((m) => m.role === "toolResult")!;
    const raw_text = tool_result.content.find((part) => part.type === "text")!.text;
    expect(Buffer.byteLength(raw_text)).toBeLessThanOrEqual(AGENT_SUBAGENT_BATCH_RESULT_MAX_BYTES);
    const { results } = JSON.parse(raw_text) as { results: AgentSubagentToolResult[] };
    expect(results).toHaveLength(4);
    for (const item of results) {
      expect(item.truncated).toBe(true);
      expect(item.result_file).toBe(`${item.work_dir}/result.md`);
    }
    // 单只已落盘的完整 24 KiB 原文绝对不能被批内收窄覆盖成 16 KiB 截断版。
    expect(fs.readFileSync(path.join(temp_root, results[0]!.result_file!), "utf8")).toBe(
      oversized_single,
    );
    expect(fs.readFileSync(path.join(temp_root, results[1]!.result_file!), "utf8")).toBe(
      medium_body("乙"),
    );
    expect(fs.readFileSync(path.join(temp_root, results[2]!.result_file!), "utf8")).toBe(
      medium_body("丙"),
    );
    expect(fs.readFileSync(path.join(temp_root, results[3]!.result_file!), "utf8")).toBe(
      medium_body("丁"),
    );
  });

  /** 在内存数据库中打开真实会话，工作区、供应商和批量任务由用例控制。 */
  async function create_service({
    acp,
    batch_translation,
    batch_requests,
    concurrency_limit = 0,
    prepare = async (data) => ({
      data: Buffer.from(data).toString("base64"),
      mimeType: "image/webp",
      width: 1,
      height: 1,
    }),
    catalog = builtin_catalog,
    unattended = false,
  }: {
    acp?: AcpService;
    batch_requests?: Parameters<typeof AgentService.open>[0]["batchRequests"];
    batch_translation?: Parameters<typeof AgentService.open>[0]["batchTranslation"];
    concurrency_limit?: number;
    prepare?: Parameters<typeof AgentService.open>[0]["images"]["prepare"];
    catalog?: PiModelCatalogReader;
    unattended?: boolean;
  } = {}) {
    const read_items = vi.fn<() => JsonRecord[]>(() => []);
    let agent_model_id: "active" | "next" = "active";
    let batch_model_id: string | null = null;
    let media_model_id: string | null = null;
    let personality: string | null = null;
    let instruction: string | null = null;
    let search_selection: string | null = null;
    let search_models: Array<{ id: string; api_key: string }> = [];
    const settings = {
      read_setting: () => ({
        app_language: "ZH" as const,
        agent_personality: personality,
        agent_instruction: instruction,
        model_selection: {
          agent: agent_model_id,
          agent_batch_translation: batch_model_id,
          agent_search: search_selection,
          agent_media: media_model_id,
        },
        search_models,
        providers: [
          {
            id: "prov-media",
            provider: "custom",
            name: "Media",
            api_url: "https://media.test/v1",
            api_key: "media-key",
            protocol: "openai-responses",
            models: [
              {
                id: "media",
                model_id: "media-model",
                thinking: { level: "HIGH" },
                generation: { temperature: 0.4 },
              },
            ],
          },
          {
            id: "prov-active",
            provider: "custom",
            name: "Test",
            protocol: "openai-completions",
            api_url: "https://example.test/v1",
            api_key: "secret",
            models: [
              {
                id: "active",
                thinking: { level: "OFF" },
                model_id: "test-model",
                threshold: {
                  input_token_limit: 4096,
                  output_token_limit: 1024,
                  concurrency_limit,
                },
              },
            ],
          },
          {
            id: "prov-next",
            name: "Next",
            provider: "openai",
            protocol: "openai-completions",
            api_url: "https://example.test/v1",
            api_key: "next-secret",
            models: [
              {
                id: "next",
                thinking: { level: "HIGH" },
                model_id: "next-model",
                threshold: { input_token_limit: 4096, output_token_limit: 1024 },
              },
            ],
          },
          {
            id: "prov-sakura",
            name: "Sakura",
            provider: "sakura",
            protocol: "openai-completions",
            api_url: "http://127.0.0.1:8080/v1",
            api_key: "",
            models: [
              {
                id: "sakura-1",
                thinking: { level: "OFF" },
                model_id: "sakura-14b",
                threshold: { input_token_limit: 4096, output_token_limit: 1024 },
              },
            ],
          },
        ],
      }),
    };
    const wait_held_tool = async () => {
      if (!fake_state.hold_tool_execution) return;
      await new Promise<void>((resolve) => {
        fake_state.release_tool_execution = () => {
          fake_state.hold_tool_execution = false;
          fake_state.release_tool_execution = null;
          resolve();
        };
      });
    };
    const workspace = {
      root_path: skill_test_fixture.app_root,
      uploads: {
        find_by_path: (p: string) => uploaded_file(p.slice("uploads/".length, -".png".length)),
        read_image: (id: string) => Buffer.from(id),
        upload: vi.fn(),
        open: vi.fn(),
      },
      list_files: async () => [],
      activate_path: vi.fn(async () => ({ status: "cancelled" as const })),
      read_document: vi.fn(async () => ({ path: "work/report.md", content: "报告" })),
      describe_file: vi.fn(),
      read_document_image: vi.fn(async () => ({ bytes: new Uint8Array(), mime: "image/png" })),
      read_translation_targets: vi.fn(async () => {
        await wait_held_tool();
        return { target_language: "ZH", items: [{ item_id: 1, fp: "fp-1" }] };
      }),
      invalidate_links: vi.fn(),
      ensure_subagent_directory: vi.fn(async (workDir: string) => `/virtual/ws/${workDir}`),
      activate_chat: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      cancel_uploads: vi.fn(),
      run: vi.fn<AgentWorkspacePort["run"]>(async () => {
        await wait_held_tool();
        return { images: [], execution: workspace_execution({ items: read_items() }) };
      }),
      apply_workspace: vi.fn(async () => {
        await wait_held_tool();
        return { status: "applied" };
      }),
    } satisfies AgentWorkspacePort;

    const publish = vi.fn<Parameters<typeof AgentService.open>[0]["publish"]>();
    const log_append = vi.fn();
    const runtime_gate = new ProjectOperationGate();
    const global_gate = new GlobalOperationGate(
      undefined,
      () => !runtime_gate.get_snapshot().agent,
    );
    const writable_settings = {
      ...settings,
      save_setting: vi.fn((next: JsonRecord) => {
        if ("agent_personality" in next)
          personality =
            typeof next["agent_personality"] === "string" ? next["agent_personality"] : null;
        if ("agent_instruction" in next)
          instruction =
            typeof next["agent_instruction"] === "string" ? next["agent_instruction"] : null;
      }),
      publish_settings_changed: vi.fn(),
    };
    const skills = new AgentSkillsService(
      {
        get_agent_builtin_skill_dir: () => `${skill_test_fixture.app_root}/builtin-skills`,
        get_agent_user_skill_dir: () => skill_test_fixture.skill_root,
      },
      writable_settings,
      { warning: vi.fn() },
      global_gate,
    );
    const system_skills = new AgentSystemSkillService(
      {
        get_agent_system_prompt_path: () => `${skill_test_fixture.app_root}/builtin/system.md`,
      },
      writable_settings,
      global_gate,
    );
    await skills.refresh();
    const connections = new Map<string, NodeSqliteDatabase>();
    const database = {
      open_agent_store: (project: string) => {
        let conn = connections.get(project);
        if (!conn) {
          const sqlite = new Database(":memory:");
          sqlite.exec(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE agent_chats (id TEXT PRIMARY KEY, data TEXT)",
          );
          databases.push(sqlite);
          conn = new NodeSqliteDatabase(sqlite);
          connections.set(project, conn);
        }
        return new AgentChatStorage(new AgentDatabaseAccess((cb) => cb(conn!)));
      },
    };
    const service = await AgentService.open({
      projectId: "test-project",
      projectPath: "test.lg",
      directories: {
        create: async (preferred_id) => preferred_id ?? "chat",
        claim: async (id) => id,
        remove: async () => undefined,
        schedule_prune: () => undefined,
      },
      protectedChatIds: new Set(),
      workspace,
      batchRequests: batch_requests ?? {
        run: async () => {
          throw new Error("Unexpected");
        },
      },
      database,
      ...(acp && { acp }),
      skills,
      systemSkills: system_skills,
      catalog,
      providers,
      images: { prepare, prepare_content: vi.fn() },
      batchTranslation: batch_translation ?? {
        run_under_agent: async () => ({ status: "done", run_id: "tr", progress: null }),
      },
      resources: load_agent_resources({
        get_agent_system_prompt_path: () => `${skill_test_fixture.app_root}/builtin/system.md`,
      }),
      settings,
      userAgent: "LinguaGacha/Test",
      runtimeGate: runtime_gate,
      logManager: new LogWriter(log_append).scope({ project_path: "test.lg" }),
      publish,
      unattended,
    });
    publish.mockClear();
    workspace.invalidate_links.mockClear();
    services.push(service);
    return {
      service,
      workspace,
      skills,
      publish,
      read_items,
      log_append,
      runtime_gate,
      diagnostics: () =>
        log_append.mock.calls
          .map(([p]) => p)
          .filter((p: LogAppendPayload) => p.error !== undefined),
      select_agent_model: (id: "active" | "next") => {
        agent_model_id = id;
      },
      select_media_model: (id: string | null) => {
        media_model_id = id;
      },
      select_batch_translation_model: (id: string | null) => {
        batch_model_id = id;
      },
      set_personality: (value: string | null) => {
        personality = value;
      },
      set_instruction: (value: string | null) => {
        instruction = value;
      },
      set_search_model: (id: string | null, api_key = "") => {
        search_selection = id;
        search_models = id === null ? [] : [{ id, api_key }];
      },
    };
  }
});

/** 让下一次大工具回执触发自动压缩，检查调用与结果能否成对保留。 */
async function prepare_long_tool_history(
  service: AgentService,
  read_items: ReturnType<typeof vi.fn<() => JsonRecord[]>>,
): Promise<void> {
  read_items.mockReturnValue([
    {
      item_id: 1,
      src: `Alice${"x".repeat(100_000)}`,
      dst: "",
      row_number: 1,
      file_path: "large.json",
      status: "translated",
    },
  ]);
  fake_state.context_window = TEST_COMPACTION_CONTEXT_WINDOW;
  for (const r of [1, 2, 3]) {
    await service.send_message({ text: `历史${r}${"x".repeat(16_000)}` });
    await wait_for_idle(service);
  }
}

/** 准备足够多的已完成轮次，让手动压缩能找到历史切点。 */
async function prepare_history(service: AgentService): Promise<void> {
  for (const r of [1, 2, 3, 4]) {
    await service.send_message({ text: `第${r}轮${"x".repeat(40_000)}` });
    await wait_for_idle(service);
  }
}

/** 发送回执只表示受理，等公开状态回到空闲后再检查最终结果。 */
async function wait_for_idle(service: AgentService): Promise<void> {
  await vi.waitFor(() => expect(service.get_snapshot().state).toBe("idle"));
}

/** 从公开时间线按调用身份读取 JSON 回执。 */
function read_tool_output(service: AgentService, id: string): JsonRecord {
  const entry = service
    .get_snapshot()
    .entries.find((c) => c.kind === "tool_call" && c.id.endsWith(`:${id}`));
  if (entry?.kind !== "tool_call" || entry.output === null) throw new Error(`缺少工具结果: ${id}`);
  return JSON.parse(entry.output[0]!) as JsonRecord;
}

type PublishedChange = (AgentChatChange | Extract<AgentChatEvent, { type: "snapshot_seed" }>) & {
  revision: number;
};
/** 展开批量事件并保留同一修订号，便于核对增量与快照的顺序。 */
function change_calls(publish: { mock: { calls: unknown[][] } }): Array<[string, PublishedChange]> {
  return publish.mock.calls.flatMap(([topic, payload]) => {
    const event = payload as AgentChatEvent;
    const expanded: PublishedChange[] =
      event.type === "chat_update"
        ? event.changes.map((c) => ({ ...c, revision: event.revision }))
        : [event];
    return expanded.map((item): [string, PublishedChange] => [String(topic), item]);
  });
}
