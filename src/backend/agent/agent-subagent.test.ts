import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type ImageContent,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  ConversationId,
  EntryId,
  EntryRecord,
  Storage,
  ToolExecutionApi,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { AgentChatModelBinding, AgentToolEntry } from "../../shared/agent";
import {
  AGENT_SUBAGENT_MAX_CONCURRENCY,
  AGENT_SUBAGENT_PERSONA_IDS,
} from "../../shared/agent-subagent";
import { ProjectDatabase } from "../database/database-operations";
import type { AgentChatStorage } from "../database/agent-chat-storage";
import { AgentChat } from "./agent-chat";
import { AgentRuntimeLog } from "./agent-runtime-log";
import {
  AGENT_SUBAGENT_END_ENTRY_KIND,
  AGENT_SUBAGENT_RESULT_MAX_BYTES,
  AgentSubagentView,
  pick_subagent_personas,
  read_agent_subagent_end,
  truncate_utf8_text,
  type AgentSubagentToolResult,
} from "./agent-subagent";
import { create_agent_subagent_tool } from "./tools/subagent";
import { agent_tool_result, define_agent_tool } from "./tool-definition";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const SAMPLE_PNG: ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: Buffer.from("fake-png-bytes").toString("base64"),
};

/** 模拟服务层受理并结算一轮输入。 */
async function talk(chat: AgentChat, text: string) {
  const exec = chat.begin_execution({ owner: "agent" });
  exec.phase = "running";
  const input = await chat.submit({ text }, { text, images: [] }, exec, "round");
  await chat.run(input, exec);
  await chat.finish_round(exec, exec.controller.signal.aborted ? "stopped" : "success", null);
  chat.execution = null;
  return exec;
}

describe("pick_subagent_personas、文本截断与离线终态", () => {
  it("按需随机无放回抽取 1–4 位不重样角色，越界抛出 RangeError", () => {
    for (let count = 1; count <= AGENT_SUBAGENT_MAX_CONCURRENCY; count++) {
      const picked = pick_subagent_personas(count);
      expect(picked).toHaveLength(count);
      expect(new Set(picked).size).toBe(count);
      expect(picked.every((id) => AGENT_SUBAGENT_PERSONA_IDS.includes(id))).toBe(true);
    }
    expect(() => pick_subagent_personas(0)).toThrow(RangeError);
    expect(() => pick_subagent_personas(AGENT_SUBAGENT_MAX_CONCURRENCY + 1)).toThrow(RangeError);
  });

  it("truncate_utf8_text 在 UTF-8 字符边界截断多字节文本而不产生乱码", () => {
    const sample = "你好世界🎉".repeat(50);
    const short = truncate_utf8_text(sample, 10_000);
    expect(short).toEqual({ text: sample, truncated: false });

    for (const limit of [1, 2, 3, 4, 5, 13, 14, 15, 16]) {
      const cut = truncate_utf8_text(sample, limit);
      expect(cut.truncated).toBe(true);
      expect(Buffer.byteLength(cut.text, "utf8")).toBeLessThanOrEqual(limit);
      expect(cut.text.includes("\uFFFD")).toBe(false);
    }
  });

  it("离线重建解析合法终态条目，进程强杀缺失终态时按最后模型时间戳兜底 stopped", () => {
    const start = {
      persona: "yuzu" as const,
      workDir: "work/subagents/yuzu-1",
      toolCallId: "call-1",
      batchIndex: 0,
      parentConversationId: 1 as ConversationId,
      assistantEntryId: 2 as EntryId,
      prompt: "核对术语",
      createdAt: 1000,
      model: { id: "sub-model", thinkingLevel: "HIGH" as const },
    };

    expect(
      read_agent_subagent_end({
        id: 5 as EntryId,
        conversationId: 2 as ConversationId,
        kind: AGENT_SUBAGENT_END_ENTRY_KIND,
        data: { status: "running", endedAt: 2000, averageTokensPerSecond: null },
      }),
    ).toBeUndefined();

    const crashed_view = new AgentSubagentView(2 as ConversationId, start);
    const records: EntryRecord[] = [
      {
        id: 10 as EntryId,
        conversationId: 2 as ConversationId,
        kind: "pi.assistant",
        model: [fauxAssistantMessage("中断前的输出", { timestamp: 3500 })],
      },
    ];
    crashed_view.load_records(records);
    expect(crashed_view.entries[0]).toMatchObject({
      kind: "user_message",
      delivery: "round",
      status: "stopped",
      endedAt: 3500,
      averageTokensPerSecond: null,
    });
  });
});

describe("AgentChat 子代理批派发端到端、并发隔离与重开恢复", () => {
  async function create_sqlite_project() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-subagent-"));
    roots.push(root);
    const file = path.join(root, "project.lg");
    const db = new ProjectDatabase("1.0.0");
    await db.create_project(file);
    const work_root = path.join(root, "workspace");
    fs.mkdirSync(work_root, { recursive: true });
    return { root, work_root, file, db };
  }

  async function open_chat(options: {
    store: AgentChatStorage;
    work_root: string;
    respond: (context: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>;
    created?: Storage;
    onSubagentTool?: (call: { toolName: string; workDir: string; script: string }) => void;
    holdSubagentTool?: (script: string) => Promise<void>;
    onModelEvent?: (subagentId: string | null) => void;
    model?: AgentChatModelBinding | null;
    finishSpeed?: (subagentId: string) => number | null;
    onBatchResult?: (results: AgentSubagentToolResult[]) => void;
  }) {
    const provider = fauxProvider({ models: [{ id: "sub-model", contextWindow: 256_000 }] });
    provider.setResponses(
      Array.from({ length: 64 }, () => (context: TranscriptContext) => options.respond(context)),
    );

    const models = createModels();
    models.setProvider(provider.provider);
    const append = vi.fn();
    let seq = 0;

    let chat!: AgentChat;
    const subagent_workspace_tool: ToolRegistration = define_agent_tool({
      name: "workspace_run",
      description: "restricted workspace_run fixture",
      parameters: Type.Object({ script: Type.String() }),
      execute: async (input, api: ToolExecutionApi, ctx) => {
        if (options.holdSubagentTool) {
          await Promise.race([
            options.holdSubagentTool(input.script),
            new Promise<void>((_resolve, reject) => {
              if (ctx.abortSignal?.aborted) reject(ctx.abortSignal.reason);
              else
                ctx.abortSignal?.addEventListener("abort", () => reject(ctx.abortSignal!.reason), {
                  once: true,
                });
            }),
          ]);
        }
        const meta = chat.read_running_subagent(api.conversationId, api.callId);
        options.onSubagentTool?.({
          toolName: "workspace_run",
          workDir: meta?.workDir ?? "",
          script: input.script,
        });
        return {
          ...agent_tool_result({ ok: true, workDir: meta?.workDir ?? "" }),
          output: [{ type: "text", text: JSON.stringify({ ok: true }) }, SAMPLE_PNG],
        };
      },
    });

    const subagent_tool = create_agent_subagent_tool(async (prompts, api, signal) => {
      const personas = pick_subagent_personas(prompts.length);
      const settled = await Promise.allSettled(
        prompts.map(async (prompt, batchIndex) => {
          const persona = personas[batchIndex]!;
          seq += 1;
          const workDir = `work/subagents/${persona}-t${seq}`;
          const workDirAbs = path.join(options.work_root, workDir);
          fs.mkdirSync(workDirAbs, { recursive: true });
          return chat.run_subagent({
            prompt,
            batchIndex,
            api,
            persona,
            workDir,
            workDirAbs,
            signal,
            ...(options.model === undefined ? {} : { model: options.model }),
            ...(options.finishSpeed === undefined ? {} : { finishSpeed: options.finishSpeed }),
          });
        }),
      );
      signal.throwIfAborted();
      const results = settled.map((item) => {
        if (item.status === "fulfilled") return item.value;
        throw item.reason;
      });
      options.onBatchResult?.(results);
      return results;
    });

    const read = (await options.store.read())!;
    chat = await AgentChat.open({
      documentKey: read.data.documentKey ?? read.id,
      storage: options.created ?? (await options.store.open_storage()),
      isNew: options.created !== undefined,
      readBatch: (cb) => options.store.read_batch(cb),
      cwd: options.work_root,
      models,
      tools: [subagent_tool],
      subagentTools: [subagent_workspace_tool],
      systemPrompt: () => "MAIN_SYSTEM_PROMPT",
      subagentPrompt: () => "SUBAGENT_SYSTEM_PROMPT",
      workspacePrompt: "<workspace_contract>SHARED_WORKSPACE</workspace_contract>",
      searchPrompt: () => "",
      skillsPrompt: () => "",
      continueText: () => "继续",
      log: new AgentRuntimeLog({ append }, "chat-subagent-test"),
      images: {
        prepare_jpeg: async (img) => ({
          data: img.data,
          mimeType: "image/jpeg",
          width: 1,
          height: 1,
        }),
      },
      onChange: () => {},
      onModelEvent: (_event, subagentId) => options.onModelEvent?.(subagentId),
    });
    await chat.configure(provider.getModel(), "off");
    return { chat, append };
  }

  it("单次批派发真并发执行、先完先定格耗时、验证 1:N 平铺投影、超长落盘与 SQLite 重开恢复", async () => {
    const { work_root, file, db } = await create_sqlite_project();
    const store = db.open_agent_store(file);
    let reopened: AgentChat | undefined;
    let reopenedStore: AgentChatStorage | undefined;
    try {
      const { storage: created } = await store.create("sub-e2e");

      const seen_subagent_tools: string[][] = [];
      const seen_subagent_prompts: string[] = [];
      const seen_main_prompts: string[] = [];
      const seen_work_dirs: string[] = [];
      const seen_model_event_scopes = new Set<string | null>();
      let batch_results: AgentSubagentToolResult[] = [];
      const oversized_text = "超长子代理汇报段落——".repeat(1200); // > 16 KiB

      // 让任务 A 与任务 C 各自在子工具处等待，验证同批并发；任务 B 先结束定格，随后放行 A/C。
      const entered_a = Promise.withResolvers<void>();
      const entered_c = Promise.withResolvers<void>();
      const release_ac = Promise.withResolvers<void>();

      const { chat } = await open_chat({
        store,
        created,
        work_root,
        onSubagentTool: ({ workDir }) => seen_work_dirs.push(workDir),
        onModelEvent: (subagentId) => seen_model_event_scopes.add(subagentId),
        onBatchResult: (results) => {
          batch_results = results;
        },
        holdSubagentTool: async (script) => {
          if (script === "task-a") entered_a.resolve();
          if (script === "task-c") entered_c.resolve();
          await release_ac.promise;
        },
        model: { id: "sub-model", thinkingLevel: "HIGH" },
        finishSpeed: () => 88.5,
        respond: (context) => {
          const sys = getCurrentSystemPrompt(context.messages) ?? "";
          const toolNames = getCurrentTools(context.messages)
            .map((t) => t.name)
            .sort();
          const isSubagent = sys.includes("SUBAGENT_SYSTEM_PROMPT");
          if (isSubagent) {
            seen_subagent_prompts.push(sys);
            seen_subagent_tools.push(toolNames);
            const firstUser = context.messages.find((m) => m.role === "user");
            const promptText =
              typeof firstUser?.content === "string"
                ? firstUser.content
                : (firstUser?.content.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "");
            const hasToolResult = context.messages.some((m) => m.role === "toolResult");
            if (promptText.includes("任务A") && !hasToolResult) {
              return fauxAssistantMessage([fauxToolCall("workspace_run", { script: "task-a" })], {
                stopReason: "toolUse",
              });
            }
            if (promptText.includes("任务C") && !hasToolResult) {
              return fauxAssistantMessage([fauxToolCall("workspace_run", { script: "task-c" })], {
                stopReason: "toolUse",
              });
            }
            if (promptText.includes("任务B")) {
              return fauxAssistantMessage(oversized_text);
            }
            return fauxAssistantMessage(`${promptText}已完成`);
          }

          seen_main_prompts.push(sys);
          const hasToolResult = context.messages.some((m) => m.role === "toolResult");
          if (!hasToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  prompts: [
                    "执行任务A并生成图表",
                    "执行任务B并输出详尽长报告",
                    "执行任务C验证三路并发",
                  ],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("主控已汇总全部子代理结果");
        },
      });

      const running = talk(chat, "请单批并发派发三个子代理");
      // 任务 A 与任务 C 同时进入工具阻塞，证明单次批派发确实并发运行。
      await Promise.all([entered_a.promise, entered_c.promise]);
      // 等待任务 B 独立结算并在主时间线率先定格为 success（此时 A 与 C 仍 running）。
      await vi.waitFor(() => {
        const subRows = chat.entries.filter(
          (e): e is AgentToolEntry => e.kind === "tool_call" && e.toolName === "subagent",
        );
        expect(subRows).toHaveLength(3);
        expect(subRows[0]!.status).toBe("running");
        expect(subRows[1]!.status).toBe("success");
        expect(subRows[1]!.endedAt).not.toBeNull();
        expect(subRows[2]!.status).toBe("running");
      });
      release_ac.resolve();
      await running;

      // 1. 提示词与工具严格隔离；主会话保留系统提示，子代理仅获受限工具。
      expect(
        seen_main_prompts.every(
          (p) => p.includes("MAIN_SYSTEM_PROMPT") && !p.includes("SUBAGENT_SYSTEM_PROMPT"),
        ),
      ).toBe(true);
      expect(seen_subagent_prompts.length).toBeGreaterThanOrEqual(3);
      expect(
        seen_subagent_prompts.every(
          (p) => p.includes("SUBAGENT_SYSTEM_PROMPT") && p.includes("SHARED_WORKSPACE"),
        ),
      ).toBe(true);
      expect(seen_subagent_tools).toEqual(seen_subagent_tools.map(() => ["workspace_run"]));
      expect(seen_work_dirs).toHaveLength(2);

      // 2. 右侧列表与主时间线 1:N 平铺展开均严格按 batchIndex 排序（A → B → C），互不重样。
      const subagents = chat.subagents;
      expect(subagents).toHaveLength(3);
      expect(new Set(subagents.map((s) => s.persona)).size).toBe(3);
      expect(subagents.every((s) => s.status === "success" && s.endedAt !== null)).toBe(true);

      const toolEntries = chat.entries.filter(
        (e): e is AgentToolEntry => e.kind === "tool_call" && e.toolName === "subagent",
      );
      expect(toolEntries).toHaveLength(3);
      expect(toolEntries.map((e) => e.subagent?.id)).toEqual(subagents.map((s) => s.id));
      expect(toolEntries.map((e) => (JSON.parse(e.input) as { prompt: string }).prompt)).toEqual([
        "执行任务A并生成图表",
        "执行任务B并输出详尽长报告",
        "执行任务C验证三路并发",
      ]);

      // 3. 批回执按原下标返回，任务 B 超过 16KB 截断并将完整原文落盘到 result.md。
      expect(batch_results).toHaveLength(3);
      const bigResult = batch_results[1]!;
      expect(bigResult.truncated).toBe(true);
      expect(bigResult.result_file).toMatch(/^work\/subagents\/.+\/result\.md$/);
      expect(Buffer.byteLength(bigResult.result, "utf8")).toBeLessThanOrEqual(
        AGENT_SUBAGENT_RESULT_MAX_BYTES,
      );
      expect(fs.readFileSync(path.join(work_root, bigResult.result_file!), "utf8")).toBe(
        oversized_text,
      );
      // 核对主会话历史中真实落盘的 toolResult JSON 契约为 `{ results: [...] }`。
      const toolResultRecord = chat.view
        .branch_records()
        .find((r) => r.model?.some((m) => m.role === "toolResult"));
      const toolResultMsg = toolResultRecord?.model?.find((m) => m.role === "toolResult");
      const rawJson = toolResultMsg?.content.find((p) => p.type === "text")?.text ?? "";
      expect((JSON.parse(rawJson) as { results: AgentSubagentToolResult[] }).results).toEqual(
        batch_results,
      );

      // 4. 按需拉取子代理时间线、完整指标、终态均速与工具图片，并确认测速事件隔离。
      expect(seen_model_event_scopes.has(null)).toBe(true);
      const subWithImage = toolEntries[0]!.subagent!;
      expect(seen_model_event_scopes.has(subWithImage.id)).toBe(true);
      const liveSnapshot = await chat.read_subagent_snapshot("sub-e2e", subWithImage.id);
      const livePrompt = liveSnapshot.entries[0];
      expect(livePrompt?.kind === "user_message" && livePrompt.delivery === "round").toBe(true);
      if (livePrompt?.kind === "user_message" && livePrompt.delivery === "round") {
        expect(livePrompt.status).toBe("success");
        expect(livePrompt.endedAt).not.toBeNull();
        expect(livePrompt.averageTokensPerSecond).toBe(88.5);
      }
      expect(liveSnapshot.context.tokens).toBeGreaterThan(0);
      expect(liveSnapshot.usage.output).toBeGreaterThan(0);
      expect(liveSnapshot.tokenSpeed).toBeNull();
      const subTool = liveSnapshot.entries.find(
        (e) => e.kind === "tool_call" && e.toolName === "workspace_run",
      );
      expect(subTool).toBeDefined();
      expect(subTool!.imageCount).toBe(1);
      const liveImg = await chat.read_subagent_tool_image(subWithImage.id, subTool!.id, 0);
      expect(liveImg).toEqual(SAMPLE_PNG);

      // 5. 全树用量计入子代理产出。
      const usageBeforeClose = { ...chat.usage };
      expect(usageBeforeClose.cacheWrite).toBeGreaterThan(0);
      expect(usageBeforeClose.output).toBeGreaterThan(2000);

      // 6. 关闭 SQLite 并重开：恢复全树用量、1:N 主时间线顺序、每只独立终态耗时与离线图片。
      const expectedSummaryIds = subagents.map((s) => s.id);
      const expectedEndedAts = subagents.map((s) => s.endedAt);
      await chat.close();
      await store.close();

      reopenedStore = db.open_agent_store(file);
      const opened = await open_chat({
        store: reopenedStore,
        work_root,
        respond: () => fauxAssistantMessage("新一轮普通回复"),
      });
      reopened = opened.chat;
      expect(reopened.usage).toEqual(usageBeforeClose);
      expect(reopened.subagents.map((s) => s.id)).toEqual(expectedSummaryIds);
      expect(reopened.subagents.map((s) => s.endedAt)).toEqual(expectedEndedAts);
      const reopenedToolEntries = reopened.entries.filter(
        (e): e is AgentToolEntry => e.kind === "tool_call" && e.toolName === "subagent",
      );
      expect(reopenedToolEntries.map((e) => e.subagent?.id)).toEqual(expectedSummaryIds);
      expect(reopenedToolEntries.map((e) => e.endedAt)).toEqual(expectedEndedAts);

      const offlineSnapshot = await reopened.read_subagent_snapshot("sub-e2e", subWithImage.id);
      expect(offlineSnapshot.model).toEqual({ id: "sub-model", thinkingLevel: "HIGH" });
      expect(offlineSnapshot.entries.some((e) => e.kind === "assistant_message")).toBe(true);
      expect(offlineSnapshot.context.tokens).toBeGreaterThan(0);
      expect(offlineSnapshot.usage).toEqual(liveSnapshot.usage);
      const offlinePrompt = offlineSnapshot.entries[0];
      expect(
        offlinePrompt?.kind === "user_message" &&
          offlinePrompt.delivery === "round" &&
          offlinePrompt.status === "success" &&
          offlinePrompt.averageTokensPerSecond === 88.5,
      ).toBe(true);
      const offlineImg = await reopened.read_subagent_tool_image(subWithImage.id, subTool!.id, 0);
      expect(offlineImg).toEqual(SAMPLE_PNG);

      // 7. 新普通轮次后右侧当前批次清空，但历史子代理仍可随时回看。
      await talk(reopened, "普通追问");
      expect(reopened.subagents).toEqual([]);
      const archived = await reopened.read_subagent_snapshot("sub-e2e", subWithImage.id);
      expect(archived.entries.some((e) => e.id === subTool!.id)).toBe(true);
    } finally {
      await reopened?.close();
      await reopenedStore?.close();
      await store.close();
      await db.close();
    }
  });

  it("主对话 stop 级联取消整批中仍在运行的子代理，已完成的子代理保留独立 success 终态", async () => {
    const { work_root, file, db } = await create_sqlite_project();
    const store = db.open_agent_store(file);
    let chat: AgentChat | undefined;
    try {
      const { storage: created } = await store.create("sub-stop");
      const tool_entered = Promise.withResolvers<void>();
      const never_finish = Promise.withResolvers<void>();

      const opened = await open_chat({
        store,
        created,
        work_root,
        holdSubagentTool: async () => {
          tool_entered.resolve();
          await never_finish.promise;
        },
        respond: (context) => {
          const sys = getCurrentSystemPrompt(context.messages) ?? "";
          if (sys.includes("SUBAGENT_SYSTEM_PROMPT")) {
            const firstUser = context.messages.find((m) => m.role === "user");
            const text =
              typeof firstUser?.content === "string"
                ? firstUser.content
                : (firstUser?.content.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "");
            if (text.includes("快任务")) return fauxAssistantMessage("快任务完成");
            return fauxAssistantMessage([fauxToolCall("workspace_run", { script: "sleep" })], {
              stopReason: "toolUse",
            });
          }
          return fauxAssistantMessage(
            [fauxToolCall("subagent", { prompts: ["快任务", "长耗时子任务"] })],
            { stopReason: "toolUse" },
          );
        },
      });
      chat = opened.chat;

      const boundaryBefore = chat.read_history_boundary();
      const running = talk(chat, "启动后中断");
      await tool_entered.promise;
      // 等第 0 只快任务先落盘 success 终态，再触发主对话 stop。
      await vi.waitFor(() => {
        expect(chat!.subagents).toHaveLength(2);
        expect(chat!.subagents[0]!.status).toBe("success");
        expect(chat!.subagents[1]!.status).toBe("running");
      });

      chat.execution?.controller.abort(new Error("user stopped"));
      await chat.stop();
      await running;

      expect(chat.read_history_boundary()).toBe(boundaryBefore);
      expect(chat.subagents.map((s) => s.status)).toEqual(["success", "stopped"]);
      const stoppedSnapshot = await chat.read_subagent_snapshot("sub-stop", chat.subagents[1]!.id);
      const stoppedPrompt = stoppedSnapshot.entries[0];
      expect(
        stoppedPrompt?.kind === "user_message" &&
          stoppedPrompt.delivery === "round" &&
          stoppedPrompt.status === "stopped" &&
          stoppedPrompt.endedAt !== null,
      ).toBe(true);
    } finally {
      await chat?.close();
      await store.close();
      await db.close();
    }
  });
});
