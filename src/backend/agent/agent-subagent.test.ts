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
  AgentSubagentPool,
  AgentSubagentView,
  read_agent_subagent_end,
  truncate_utf8_text,
} from "./agent-subagent";
import { create_agent_subagent_tool } from "./tools/subagent";
import { agent_tool_result, AgentToolError, define_agent_tool } from "./tool-definition";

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

describe("AgentSubagentPool 与文本截断", () => {
  it("四槽随机分配不重样，满槽抛出并发上限工具错误且释放幂等并可复用", () => {
    const pool = new AgentSubagentPool();

    const leases = Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY }, () => pool.acquire());
    expect(new Set(leases.map((lease) => lease.persona)).size).toBe(
      AGENT_SUBAGENT_PERSONA_IDS.length,
    );

    // 满槽时同步抛出结构化并发上限错误，不做排队等待。
    const expect_limit_error = () => {
      try {
        pool.acquire();
        expect.unreachable("满槽应直接抛出 AgentToolError");
      } catch (error) {
        expect(error).toBeInstanceOf(AgentToolError);
        expect((error as AgentToolError).details).toEqual({
          code: "subagent_concurrency_limit",
          limit: AGENT_SUBAGENT_MAX_CONCURRENCY,
        });
      }
    };
    expect_limit_error();

    const freed_persona = leases[0]!.persona;
    leases[0]!.release();
    leases[0]!.release(); // 重复释放幂等，不得重复回池。
    const reacquired = pool.acquire();
    expect(reacquired.persona).toBe(freed_persona);
    expect_limit_error();

    reacquired.release();
    for (const lease of leases.slice(1)) lease.release();

    // 全部归还后可再次完整获取 4 个互不重复的角色。
    const second_round = Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY }, () =>
      pool.acquire(),
    );
    expect(new Set(second_round.map((lease) => lease.persona)).size).toBe(
      AGENT_SUBAGENT_MAX_CONCURRENCY,
    );
    for (const lease of second_round) lease.release();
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

describe("AgentChat 子代理端到端、隔离与重开恢复", () => {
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
    pool?: AgentSubagentPool;
    onSubagentTool?: (call: { toolName: string; workDir: string }) => void;
    holdSubagentTool?: () => Promise<void>;
    onModelEvent?: (subagentId: string | null) => void;
    model?: AgentChatModelBinding | null;
    finishSpeed?: (subagentId: string) => number | null;
  }) {
    const provider = fauxProvider({ models: [{ id: "sub-model", contextWindow: 256_000 }] });
    provider.setResponses(
      Array.from({ length: 64 }, () => (context: TranscriptContext) => options.respond(context)),
    );

    const models = createModels();
    models.setProvider(provider.provider);
    const append = vi.fn();
    const pool = options.pool ?? new AgentSubagentPool();
    let seq = 0;

    let chat!: AgentChat;
    const subagent_workspace_tool: ToolRegistration = define_agent_tool({
      name: "workspace_run",
      description: "restricted workspace_run fixture",
      parameters: Type.Object({ script: Type.String() }),
      execute: async (_input, api: ToolExecutionApi, ctx) => {
        if (options.holdSubagentTool) {
          await Promise.race([
            options.holdSubagentTool(),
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
        options.onSubagentTool?.({ toolName: "workspace_run", workDir: meta?.workDir ?? "" });
        return {
          ...agent_tool_result({ ok: true, workDir: meta?.workDir ?? "" }),
          output: [{ type: "text", text: JSON.stringify({ ok: true }) }, SAMPLE_PNG],
        };
      },
    });

    const subagent_tool = create_agent_subagent_tool(async (prompt, api, signal) => {
      const lease = pool.acquire();
      try {
        seq += 1;
        const workDir = `work/subagents/${lease.persona}-t${seq}`;
        const workDirAbs = path.join(options.work_root, workDir);
        fs.mkdirSync(workDirAbs, { recursive: true });
        return await chat.run_subagent({
          prompt,
          api,
          persona: lease.persona,
          workDir,
          workDirAbs,
          signal,
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.finishSpeed === undefined ? {} : { finishSpeed: options.finishSpeed }),
        });
      } finally {
        lease.release();
      }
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

  it("并发执行多路子代理，验证工具边界、超长结果落盘、图片与 SQLite 重开全树用量及历史回看", async () => {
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
      const oversized_text = "超长子代理汇报段落——".repeat(1200); // > 16 KB
      expect(Buffer.byteLength(oversized_text, "utf8")).toBeGreaterThan(
        AGENT_SUBAGENT_RESULT_MAX_BYTES,
      );

      const { chat } = await open_chat({
        store,
        created,
        work_root,
        onSubagentTool: ({ workDir }) => seen_work_dirs.push(workDir),
        onModelEvent: (subagentId) => seen_model_event_scopes.add(subagentId),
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
              return fauxAssistantMessage(
                [fauxToolCall("workspace_run", { script: "console.log('a')" })],
                { stopReason: "toolUse" },
              );
            }
            if (promptText.includes("任务B")) {
              return fauxAssistantMessage(oversized_text);
            }
            return fauxAssistantMessage("任务A已完成分析");
          }

          seen_main_prompts.push(sys);
          const hasToolResult = context.messages.some((m) => m.role === "toolResult");
          if (!hasToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", { prompt: "执行任务A并生成图表" }),
                fauxToolCall("subagent", { prompt: "执行任务B并输出详尽长报告" }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("主控已汇总全部子代理结果");
        },
      });

      await talk(chat, "请并行派发两个子代理");

      // 1. 提示词与工具严格隔离：主会话保留原系统提示且不混入子代理提示；子代理只拿到受限工具。
      expect(
        seen_main_prompts.every(
          (p) => p.includes("MAIN_SYSTEM_PROMPT") && !p.includes("SUBAGENT_SYSTEM_PROMPT"),
        ),
      ).toBe(true);
      expect(seen_subagent_prompts.length).toBeGreaterThanOrEqual(2);
      expect(
        seen_subagent_prompts.every(
          (p) => p.includes("SUBAGENT_SYSTEM_PROMPT") && p.includes("SHARED_WORKSPACE"),
        ),
      ).toBe(true);
      expect(seen_subagent_tools).toEqual(seen_subagent_tools.map(() => ["workspace_run"]));
      expect(seen_work_dirs).toHaveLength(1);
      expect(seen_work_dirs[0]).toMatch(/^work\/subagents\/(yuzu|serena|rin|ruri)-t\d+$/);

      // 2. 右侧最新批次展示 2 只互不重样的子代理，主时间线对应工具条携带 subagent 元数据。
      const subagents = chat.subagents;
      expect(subagents).toHaveLength(2);
      expect(new Set(subagents.map((s) => s.persona)).size).toBe(2);
      expect(subagents.every((s) => s.status === "success")).toBe(true);

      const toolEntries = chat.entries.filter(
        (e): e is AgentToolEntry => e.kind === "tool_call" && e.toolName === "subagent",
      );
      expect(toolEntries).toHaveLength(2);
      expect(
        toolEntries.map((e) => e.subagent?.id ?? "").sort((a, b) => a.localeCompare(b)),
      ).toEqual(subagents.map((s) => s.id).sort((a, b) => a.localeCompare(b)));

      // 3. 任务 B 超过 16KB 被截断并把完整原文落盘到专属工作目录 result.md。
      const results = toolEntries.map(
        (e) => JSON.parse(e.output!.join("")) as Record<string, unknown>,
      );
      const bigResult = results.find((r) => r["truncated"] === true)!;
      expect(bigResult).toBeDefined();
      expect(bigResult["result_file"]).toMatch(/^work\/subagents\/.+\/result\.md$/);
      expect(Buffer.byteLength(String(bigResult["result"]), "utf8")).toBeLessThanOrEqual(
        AGENT_SUBAGENT_RESULT_MAX_BYTES,
      );
      expect(fs.readFileSync(path.join(work_root, String(bigResult["result_file"])), "utf8")).toBe(
        oversized_text,
      );

      // 4. 按需拉取子代理时间线、完整指标、终态均速与工具图片，并确认测速事件按主/子会话隔离派发。
      expect(seen_model_event_scopes.has(null)).toBe(true);
      const subWithImage = toolEntries.find((e) => e.input.includes("任务A"))!.subagent!;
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

      // 5. 全树用量计入子代理产出（fauxProvider 开启 cacheRetention 后将提示计入 cacheWrite/cacheRead，输出按正文估算）。
      const usageBeforeClose = { ...chat.usage };
      expect(usageBeforeClose.cacheWrite).toBeGreaterThan(0);
      // 任务 B 输出超过 16KB 正文，若遗漏子代理 UsageDoc 则总输出远小于该值。
      expect(usageBeforeClose.output).toBeGreaterThan(2000);

      // 6. 关闭 SQLite 并重开：无写入恢复历史 subagent 元数据、全树用量 100% 一致、子代理时间线与图片完整可读。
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
      expect(reopened.subagents).toHaveLength(2);
      const reopenedToolEntries = reopened.entries.filter(
        (e) => e.kind === "tool_call" && e.toolName === "subagent",
      );
      expect(reopenedToolEntries.every((e) => e.subagent !== undefined)).toBe(true);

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

      // 7. 主对话发起新一轮无子代理请求后，右侧当前批次清空，但历史子代理仍可随时回看。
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

  it("主对话 stop 级联取消运行中的子代理，且主会话历史边界不受子代理干扰", async () => {
    const { work_root, file, db } = await create_sqlite_project();
    const store = db.open_agent_store(file);
    let chat: AgentChat | undefined;
    try {
      const { storage: created } = await store.create("sub-stop");
      const tool_entered = Promise.withResolvers<void>();
      const never_finish = Promise.withResolvers<void>();
      const pool = new AgentSubagentPool();

      const opened = await open_chat({
        store,
        created,
        work_root,
        pool,
        holdSubagentTool: async () => {
          tool_entered.resolve();
          await never_finish.promise;
        },
        respond: (context) => {
          const sys = getCurrentSystemPrompt(context.messages) ?? "";
          if (sys.includes("SUBAGENT_SYSTEM_PROMPT")) {
            return fauxAssistantMessage([fauxToolCall("workspace_run", { script: "sleep" })], {
              stopReason: "toolUse",
            });
          }
          return fauxAssistantMessage([fauxToolCall("subagent", { prompt: "长耗时子任务" })], {
            stopReason: "toolUse",
          });
        },
      });
      chat = opened.chat;

      const boundaryBefore = chat.read_history_boundary();
      const running = talk(chat, "启动后中断");
      await tool_entered.promise;

      chat.execution?.controller.abort(new Error("user stopped"));
      await chat.stop();
      await running;

      // 停止后子代理被级联中断、终态条目落盘为 stopped、槽位全部归还、主会话历史边界未被子代理改写。
      expect(chat.read_history_boundary()).toBe(boundaryBefore);
      expect(chat.subagents).toHaveLength(1);
      expect(chat.subagents[0]!.status).toBe("stopped");
      const stoppedSnapshot = await chat.read_subagent_snapshot("sub-stop", chat.subagents[0]!.id);
      const stoppedPrompt = stoppedSnapshot.entries[0];
      expect(
        stoppedPrompt?.kind === "user_message" &&
          stoppedPrompt.delivery === "round" &&
          stoppedPrompt.status === "stopped" &&
          stoppedPrompt.endedAt !== null,
      ).toBe(true);

      const leases = Array.from({ length: AGENT_SUBAGENT_MAX_CONCURRENCY }, () => pool.acquire());
      expect(leases).toHaveLength(AGENT_SUBAGENT_MAX_CONCURRENCY);
      for (const lease of leases) lease.release();
    } finally {
      await chat?.close();
      await store.close();
      await db.close();
    }
  });
});
