import { act, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_CHAT_EVENT_TOPIC,
  create_agent_skill_display_descriptions,
  type AgentChatSnapshot,
  type AgentEntry,
  type AgentEntryStatus,
  type AgentPendingQuestion,
} from "@shared/agent";
import { AGENT_QUESTION_TIMEOUT_MS } from "./agent-question-countdown";
import { AgentChatStore } from "./agent-chat-store";
import { AGENT_INPUT_HISTORY_STORAGE_KEY } from "./agent-input-history";

const api = vi.hoisted(() => ({
  api_get: vi.fn(),
  api_fetch: vi.fn(),
  api_upload: vi.fn(),
  open_event_stream: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => api);

const TEST_SKILLS: AgentChatSnapshot["skills"] = [
  {
    name: "glossary-audit",
    displayDescriptions: create_agent_skill_display_descriptions("审校术语"),
  },
  {
    name: "corpus-search",
    displayDescriptions: create_agent_skill_display_descriptions("检索语料"),
  },
];

class FakeEventSource {
  public onopen: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, EventListener>();
  private revision = 0;

  public get current_revision(): number {
    return this.revision;
  }

  public addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }

  public close(): void {}

  public emit(type: string, payload: unknown): void {
    let next = payload;
    if (type === AGENT_CHAT_EVENT_TOPIC && typeof payload === "object" && payload !== null) {
      const record = payload as Record<string, unknown>;
      if (typeof record["revision"] === "number") this.revision = record["revision"];
      else {
        this.revision += 1;
        next = { ...record, revision: this.revision };
      }
    }
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(next) }));
  }

  public change(payload: Record<string, unknown>): void {
    const { revision, ...change } = payload;
    this.emit(AGENT_CHAT_EVENT_TOPIC, { type: "chat_update", revision, changes: [change] });
  }

  public emit_raw(type: string, data: string): void {
    this.listeners.get(type)?.(new MessageEvent(type, { data }));
  }
}

describe("AgentChatStore", () => {
  let stream: FakeEventSource;
  let on_error: ReturnType<typeof vi.fn<(error: unknown, context: "question" | "restore") => void>>;
  const stores: AgentChatStore[] = [];

  beforeEach(() => {
    window.localStorage.clear();
    stream = new FakeEventSource();
    on_error = vi.fn();
    api.api_get.mockReset().mockResolvedValue(
      snapshot({
        entries: [assistant("assistant-1", "已恢复", "success", 1)],
        skills: TEST_SKILLS,
      }),
    );
    api.api_fetch.mockReset().mockImplementation(async () => ({
      revision: stream.current_revision,
      status: "accepted",
    }));
    api.api_upload.mockReset();
    api.open_event_stream.mockReset().mockReturnValue(stream);
  });

  afterEach(() => {
    while (stores.length > 0) stores.pop()!.dispose();
    vi.useRealTimers();
  });

  async function create_ready_store(project_id?: string): Promise<AgentChatStore> {
    const store = new AgentChatStore(window.localStorage, on_error, project_id);
    stores.push(store);
    store.connect();
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
    return store;
  }

  it("先订阅后恢复 snapshot，按 revision 丢弃旧帧并在缺口、损坏帧与重连时自愈", async () => {
    const seed = Promise.withResolvers<AgentChatSnapshot>();
    api.api_get
      .mockReturnValueOnce(seed.promise)
      .mockResolvedValueOnce(
        snapshot({
          revision: 3,
          context: { tokens: 300, compactable: true },
        }),
      )
      .mockResolvedValueOnce(
        snapshot({
          revision: 4,
          entries: [assistant("assistant-recovered", "已校正", "success", 2)],
        }),
      )
      .mockResolvedValueOnce(
        snapshot({
          revision: 5,
          entries: [assistant("assistant-1", "重连已恢复", "success", 1)],
        }),
      );

    const store = new AgentChatStore(window.localStorage, on_error);
    stores.push(store);
    store.connect();
    // 快照恢复前到达的增量事件在恢复后重放。
    stream.change({
      type: "entry_upsert",
      entry: assistant("assistant-1", "订阅期条目", "running", 1),
    });
    seed.resolve(snapshot({ state: "running" }));
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
    expect(store.timeline.entry("assistant-1")).toMatchObject({ parts: [{ text: "订阅期条目" }] });

    // 旧 revision 被丢弃，缺口触发完整快照自愈。
    stream.change({
      type: "context",
      revision: 1,
      context: { tokens: 100, compactable: false },
    });
    expect(store.get_controls().context.tokens).toBeNull();
    stream.change({
      type: "context",
      revision: 3,
      context: { tokens: 999, compactable: true },
    });
    await vi.waitFor(() => expect(api.api_get).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
    expect(store.get_controls().context).toEqual({ tokens: 300, compactable: true });

    // 损坏帧触发自愈，断线后重连再次拉取权威快照。
    stream.emit_raw(AGENT_CHAT_EVENT_TOPIC, "{");
    await vi.waitFor(() => expect(store.timeline.entry("assistant-recovered")).toBeDefined());

    stream.onerror?.();
    expect(store.get_controls().transport).toBe("disconnected");
    stream.onopen?.();
    stream.onopen?.();
    await vi.waitFor(() => expect(api.api_get).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
    expect(store.timeline.entry("assistant-1")).toMatchObject({ parts: [{ text: "重连已恢复" }] });
  });

  it("同批次原子发布控制与正文，独立切片去重，新会话身份清理草稿", async () => {
    api.api_get.mockResolvedValue(
      snapshot({
        doing: "检查章节",
        completedRound: { roundId: "previous-round", exported: true },
        usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1 },
        entries: [assistant("assistant-1", "初始", "running", 1)],
        skills: TEST_SKILLS,
      }),
    );
    const store = await create_ready_store();
    const entry_observed = vi.fn(() => {
      expect(store.timeline.entry("assistant-1")).toMatchObject({
        status: "success",
        parts: [{ text: "已完成" }],
      });
      expect(store.get_controls()).toMatchObject({
        state: "idle",
        model: { id: "claude-opus", thinkingLevel: "HIGH" },
        doing: "完成",
        completedRound: { roundId: "completed-round", exported: true },
        usage: { input: 20, output: 4, cacheRead: 12, cacheWrite: 2 },
      });
    });
    store.timeline.subscribe_entry("assistant-1", entry_observed);
    const controls_changed = vi.fn();
    const speed_changed = vi.fn();
    const output_changed = vi.fn();
    store.subscribe_controls(controls_changed);
    store.subscribe_token_speed(speed_changed);
    store.subscribe_run_output(output_changed);

    stream.emit(AGENT_CHAT_EVENT_TOPIC, {
      type: "chat_update",
      changes: [
        { type: "entry_upsert", entry: assistant("assistant-1", "已完成", "success", 1) },
        { type: "chat_status", state: "running" },
        { type: "chat_status", state: "idle" },
        { type: "model", model: { id: "claude-opus", thinkingLevel: "HIGH" } },
        { type: "doing", doing: "完成" },
        {
          type: "completed_round",
          completedRound: { roundId: "completed-round", exported: true },
        },
        { type: "usage", usage: { input: 20, output: 4, cacheRead: 12, cacheWrite: 2 } },
      ],
    });
    expect(entry_observed).toHaveBeenCalledOnce();
    expect(controls_changed).toHaveBeenCalledOnce();

    // 速度与运行输出独立发布且相同值去重。
    const output = { entryId: "tool:1", stdout: "进度\n", stderr: "", line: "进度" };
    stream.change({ type: "token_speed", tokenSpeed: { roundId: "r1", tokensPerSecond: 42.25 } });
    stream.change({ type: "token_speed", tokenSpeed: { roundId: "r1", tokensPerSecond: 42.25 } });
    stream.change({ type: "run_output", runOutput: output });
    stream.change({ type: "run_output", runOutput: { ...output } });
    expect(speed_changed).toHaveBeenCalledOnce();
    expect(output_changed).toHaveBeenCalledOnce();

    // 对话级切模走独立工程接口并携带 chatId，不占用输入命令槽。
    api.api_fetch.mockResolvedValueOnce({ revision: 1 });
    await store.actions.selectModel({ entry_id: "gpt-5", thinking_level: "LOW" });
    expect(api.api_fetch).toHaveBeenLastCalledWith("/api/agent/model", {
      chatId: "test-chat",
      entry_id: "gpt-5",
      thinking_level: "LOW",
    });

    // 技能增量保留草稿，新 chatId 快照清空旧草稿。
    store.get_input().draft.write('草稿 @image("uploads/old.png")');
    stream.change({ type: "skills_changed", skills: TEST_SKILLS.slice(0, 1) });
    expect(store.get_skills().skills).toEqual(TEST_SKILLS.slice(0, 1));
    expect(store.get_input().draft.read().text).toBe('草稿 @image("uploads/old.png")');

    stream.emit(AGENT_CHAT_EVENT_TOPIC, {
      type: "snapshot_seed",
      snapshot: snapshot({ revision: stream.current_revision + 1, chatId: "new-chat" }),
    });
    expect(store.get_input().draft.read()).toEqual({ text: "", pending_uploads: 0 });
  });

  it("StrictMode 重放仍完成会话恢复并保留草稿", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    let store!: AgentChatStore;
    function Provider() {
      const [instance] = useState(() => new AgentChatStore(window.localStorage, on_error));
      store = instance;
      useEffect(() => {
        instance.connect();
        return () => instance.disconnect();
      }, [instance]);
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <StrictMode>
            <Provider />
          </StrictMode>,
        ),
      );
      await vi.waitFor(() => expect(store.get_controls().transport).toBe("ready"));
      expect(store.timeline.entry("assistant-1")).toMatchObject({ parts: [{ text: "已恢复" }] });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("send_after_ready 等待快照就绪再提交，恢复失败时保留草稿且不发送", async () => {
    const pending = Promise.withResolvers<AgentChatSnapshot>();
    api.api_get.mockReturnValueOnce(pending.promise);
    const ok_store = new AgentChatStore(window.localStorage, on_error, "new-project");
    stores.push(ok_store);
    const message = { text: '请阅读 @upload_file("uploads/notes.txt")' };
    ok_store.get_input().draft.write(message.text);
    ok_store.connect();

    const sent = ok_store.send_after_ready(message);
    expect(ok_store.get_controls()).toMatchObject({ command: "send", transport: "restoring" });
    expect(api.api_fetch).not.toHaveBeenCalled();
    pending.resolve(snapshot());
    await sent;
    expect(api.api_fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/agent/message",
      expect.objectContaining({ projectId: "new-project", text: message.text }),
    );
    expect(ok_store.get_input().draft.read().text).toBe("");

    const failure = new Error("snapshot offline");
    api.api_get.mockRejectedValueOnce(failure);
    api.api_fetch.mockClear();
    const failed_store = new AgentChatStore(window.localStorage, on_error, "failed-project");
    stores.push(failed_store);
    failed_store.get_input().draft.write(message.text);
    failed_store.connect();
    await failed_store.send_after_ready(message);
    expect(on_error).toHaveBeenCalledExactlyOnceWith(failure, "restore");
    expect(api.api_fetch).not.toHaveBeenCalled();
    expect(failed_store.get_input().draft.read()).toEqual({ ...message, pending_uploads: 0 });
  });

  it("命令回执附带事件时直接追平且不重拉快照，seed 非阻塞追平不扣留实时发送", async () => {
    const reconcile = Promise.withResolvers<AgentChatSnapshot | null>();
    api.api_get.mockReturnValueOnce(reconcile.promise);
    const store = new AgentChatStore(window.localStorage, on_error, "seed-project");
    stores.push(store);
    store.connect(snapshot({ revision: 1, entries: [] }));
    stream.onopen?.();
    expect(api.api_get).toHaveBeenCalledWith(
      "/api/agent/snapshot?revision=1&projectId=seed-project",
    );

    // 回执比 SSE 先到时直接应用附带事件，不额外请求全量快照；晚到 SSE 按修订幂等跳过。
    api.api_get.mockClear();
    const reply = assistant("assistant-ack", "即时回执", "running", 10);
    api.api_fetch.mockResolvedValueOnce({
      revision: 2,
      status: "accepted",
      events: [
        {
          type: "chat_update",
          revision: 2,
          changes: [
            { type: "entry_upsert", entry: reply },
            { type: "chat_status", state: "running" },
          ],
        },
      ],
    });
    await store.send_after_ready({ text: "首条发送" });
    expect(api.api_get).not.toHaveBeenCalled();
    expect(store.get_controls()).toMatchObject({ state: "running", command: null });
    expect(store.timeline.entry("assistant-ack")).toMatchObject({
      parts: [{ text: "即时回执" }],
    });

    // 迟到的旧 seed 对账与同修订 SSE 均不覆盖已推进投影。
    stream.emit(AGENT_CHAT_EVENT_TOPIC, {
      type: "chat_update",
      revision: 2,
      changes: [{ type: "chat_status", state: "idle" }],
    });
    reconcile.resolve(snapshot({ revision: 1, state: "idle", entries: [] }));
    await Promise.resolve();
    expect(store.get_controls().state).toBe("running");
  });

  it("发送重试沿用命令身份，重建 Store 查询已受理结果，切换对话取消在途发送", async () => {
    const first = await create_ready_store();
    const message = { text: "原输入" };
    first.get_input().draft.write(message.text);

    api.api_fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(first.actions.send(message)).rejects.toThrow("offline");
    const original = api.api_fetch.mock.calls.at(-1)![1];
    expect(first.get_input().draft.read().text).toBe("原输入");

    // 同一消息重试时先查 status，unknown 后沿用原 commandId。
    api.api_fetch.mockImplementation(async (path) => ({
      revision: stream.current_revision,
      status: path === "/api/agent/input-status" ? "unknown" : "accepted",
    }));
    await first.actions.send(message);
    expect(api.api_fetch.mock.calls.at(-1)![1]).toEqual(original);
    expect(first.get_input().draft.read().text).toBe("");

    // 新失败写入待确认命令后重建 Store：仅查询 input-status 即可落盘历史并清理键。
    api.api_fetch.mockRejectedValueOnce(new Error("lost reply"));
    await expect(first.actions.send(message)).rejects.toThrow("lost reply");
    first.disconnect();
    api.api_fetch
      .mockClear()
      .mockResolvedValue({ revision: stream.current_revision, status: "accepted" });
    const reopened = await create_ready_store();
    expect(api.api_fetch).toHaveBeenCalledOnce();
    expect(api.api_fetch.mock.calls[0]![0]).toBe("/api/agent/input-status");
    expect(reopened.get_input().read_history()).toContain(message.text);

    // 未确认发送期间切换到新对话，原发送取消并清理草稿和存储键。
    stream.onopen?.();
    api.api_fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(reopened.actions.send({ text: "待确认" })).rejects.toThrow("offline");
    const prev_chat = reopened.get_chat_id();
    reopened.get_input().draft.write("旧草稿");
    const status = Promise.withResolvers<unknown>();
    api.api_fetch
      .mockClear()
      .mockImplementation(async (path) =>
        path === "/api/agent/input-status" ? status.promise : { revision: 0, status: "accepted" },
      );
    const sending = reopened.actions.send({ text: "原对话新输入" });
    await vi.waitFor(() => expect(api.api_fetch).toHaveBeenCalledOnce());
    api.api_get.mockResolvedValue(snapshot({ chatId: "other-chat" }));
    stream.onopen?.();
    await vi.waitFor(() => expect(reopened.get_chat_id()).toBe("other-chat"));
    status.resolve({ revision: stream.current_revision, status: "unknown" });
    await expect(sending).rejects.toMatchObject({ code: "runtime.cancelled" });
    expect(reopened.get_input().draft.read().text).toBe("");
    expect(window.localStorage.getItem(`agent.pending_input_command:${prev_chat}`)).toBeNull();
  });

  it("发送去重、迟到 ack 保留等待期新草稿/上传、晚于 SSE 重放且非法 ack 不锁死", async () => {
    const store = await create_ready_store();
    const draft = store.get_input().draft;
    draft.write("  原草稿  ");

    // 同一帧重复发送仅受理首个，等待期改写草稿不被迟到 ack 清空。
    const first_ack = Promise.withResolvers<unknown>();
    api.api_fetch.mockReturnValueOnce(first_ack.promise);
    const first = store.actions.send({ text: "  原草稿  " });
    const duplicate = store.actions.send({ text: "第二次" });
    await duplicate;
    expect(api.api_fetch).toHaveBeenCalledOnce();
    expect(api.api_fetch).toHaveBeenCalledWith(
      "/api/agent/message",
      expect.objectContaining({ text: "原草稿" }),
    );
    draft.write("新草稿");
    stream.change({
      type: "entry_upsert",
      entry: assistant("assistant-2", "SSE 新消息", "running", 2),
    });
    stream.change({ type: "chat_status", state: "running" });
    first_ack.resolve({ revision: stream.current_revision, status: "accepted" });
    await first;
    expect(draft.read().text).toBe("新草稿");
    expect(store.get_input().read_history()).toEqual(["原草稿"]);
    expect(
      JSON.parse(window.localStorage.getItem(AGENT_INPUT_HISTORY_STORAGE_KEY) ?? "null"),
    ).toEqual(["原草稿"]);
    expect(store.get_controls().state).toBe("running");
    expect(store.timeline.entry("assistant-2")).toMatchObject({ parts: [{ text: "SSE 新消息" }] });

    // 等待期开始图片上传时，迟到 ack 也不清空草稿。
    const upload_ack = Promise.withResolvers<unknown>();
    const upload = Promise.withResolvers<unknown>();
    api.api_fetch.mockReturnValueOnce(upload_ack.promise);
    api.api_upload.mockReturnValueOnce(upload.promise);
    const send_with_upload = store.actions.send({ text: "新草稿" });
    const uploading = draft.upload_images([new File([], "image.png")], vi.fn());
    upload_ack.resolve({ revision: stream.current_revision, status: "accepted" });
    await send_with_upload;
    expect(draft.read()).toEqual({ text: "新草稿", pending_uploads: 1 });
    draft.cancel_uploads();
    upload.resolve(undefined);
    await uploading;

    // 非法 ack 抛出 TypeError，但不吞掉期间 SSE 也不锁死后续发送。
    const bad_ack = Promise.withResolvers<unknown>();
    api.api_fetch.mockReturnValueOnce(bad_ack.promise);
    const broken = store.actions.send({ text: "异常" });
    stream.change({ type: "context", context: { tokens: 200, compactable: true } });
    bad_ack.resolve({ state: "running" });
    await expect(broken).rejects.toBeInstanceOf(TypeError);
    expect(store.get_controls().context.tokens).toBe(200);
    await store.actions.send({ text: "恢复发送" });
    expect(store.get_controls().command).toBeNull();
  });

  it("队列、continue、历史修订与停止按协议转发并遵守草稿与历史边界", async () => {
    window.localStorage.setItem(AGENT_INPUT_HISTORY_STORAGE_KEY, JSON.stringify(["旧消息"]));
    const store = await create_ready_store();
    const item = { id: "queue-1", text: "稍后处理", status: "queued" as const, createdAt: 1 };
    stream.change({
      type: "input_queue",
      inputQueue: { paused: true, canSendNow: true, items: [item] },
    });
    expect(store.get_queue().inputQueue.items).toEqual([item]);

    store.get_input().draft.write("普通草稿");
    await store.actions.updateQueuedMessage(item.id, { text: "修改后" });
    await store.actions.deleteQueuedMessage(item.id);
    await store.actions.reorderQueuedMessages([item.id]);

    // 插队等待受理期间立即应用 stopping 事件。
    const queue_ack = Promise.withResolvers<unknown>();
    api.api_fetch.mockReturnValueOnce(queue_ack.promise);
    const sending_queued = store.actions.sendQueuedMessage(item.id);
    stream.change({ type: "chat_status", state: "stopping" });
    expect(store.get_controls()).toMatchObject({ command: "queue_send", state: "stopping" });
    queue_ack.resolve({ revision: stream.current_revision, status: "accepted" });
    await sending_queued;
    expect(store.get_input().draft.read().text).toBe("普通草稿");

    // 修订轮次不改写普通草稿或历史；显式 replace_history 更新历史。
    await store.actions.reviseRound("user-1", { text: "新消息" });
    expect(api.api_fetch).toHaveBeenLastCalledWith("/api/agent/round/revise", {
      chatId: expect.any(String),
      commandId: expect.any(String),
      entryId: "user-1",
      message: { text: "新消息" },
    });
    expect(store.get_input().draft.read().text).toBe("普通草稿");
    expect(store.get_input().read_history()).toEqual(["旧消息"]);
    store.get_input().replace_history("旧消息", "新消息");
    expect(store.get_input().read_history()).toEqual(["新消息"]);

    // continue 携带消息会清空匹配草稿并写入历史。
    store.get_input().draft.write("追加消息");
    await store.actions.continue({ text: "追加消息" });
    expect(api.api_fetch).toHaveBeenLastCalledWith("/api/agent/continue", {
      chatId: expect.any(String),
      commandId: expect.any(String),
      message: { text: "追加消息" },
    });
    expect(store.get_input().draft.read().text).toBe("");
    expect(store.get_input().read_history()).toEqual(["新消息", "追加消息"]);

    // 停止失败回传错误并保持运行态，成功后应用空闲快照。
    stream.change({ type: "chat_status", state: "running" });
    api.api_fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(store.actions.stop()).rejects.toThrow("offline");
    expect(store.get_controls().state).toBe("running");

    api.api_fetch.mockImplementationOnce(async () => {
      stream.change({ type: "chat_status", state: "idle" });
      return { revision: stream.current_revision, status: "accepted" };
    });
    await store.actions.stop();
    expect(api.api_fetch).toHaveBeenLastCalledWith("/api/agent/stop");
    expect(store.get_controls().state).toBe("idle");
  });

  it("提问到期提交首选项，重连保留焦点，手动回答失败后不自动重试", async () => {
    vi.useFakeTimers();
    const first_question = countdown_question("question-auto");
    api.api_get.mockResolvedValueOnce(snapshot({ pendingQuestion: first_question }));
    api.api_fetch.mockImplementationOnce(async () => {
      stream.change({ type: "pending_question", pendingQuestion: null });
      return { revision: stream.current_revision, status: "accepted" };
    });

    const store = new AgentChatStore(window.localStorage, on_error);
    stores.push(store);
    store.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get_controls().transport).toBe("ready");
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    expect(api.api_fetch).toHaveBeenCalledExactlyOnceWith("/api/agent/question/resolve", {
      id: first_question.id,
      response: { kind: "option", optionId: "safe" },
    });
    expect(store.get_controls().pendingQuestion).toBeNull();

    // 旧卡片不能代答新问题，输入焦点跨断线重连保留。
    const question = countdown_question();
    api.api_get.mockResolvedValue(snapshot({ pendingQuestion: question }));
    stream.change({ type: "pending_question", pendingQuestion: question });
    await store.actions.resolveQuestion(first_question.id, { kind: "cancel" });
    store.actions.setQuestionFocused(question.id, true);
    stream.onerror?.();
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    store.actions.reconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get_controls().transport).toBe("ready");
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    expect(api.api_fetch).toHaveBeenCalledTimes(1);

    // 手动提交占位并发与时钟，失败通知一次且重连恢复不自动重试。
    const manual_gate = Promise.withResolvers<unknown>();
    api.api_fetch.mockReturnValueOnce(manual_gate.promise);
    const manual = store.actions.resolveQuestion(question.id, { kind: "custom", text: "逐章处理" });
    await store.actions.resolveQuestion(question.id, { kind: "option", optionId: "safe" });
    store.actions.setQuestionFocused(question.id, false);
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    expect(api.api_fetch).toHaveBeenCalledTimes(2);
    expect(api.api_fetch).toHaveBeenLastCalledWith("/api/agent/question/resolve", {
      id: question.id,
      response: { kind: "custom", text: "逐章处理" },
    });
    manual_gate.reject(new Error("connection failed"));
    await manual;
    expect(on_error).toHaveBeenCalledExactlyOnceWith(expect.any(Error), "question");
    store.actions.reconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get_controls().transport).toBe("ready");
    await vi.advanceTimersByTimeAsync(AGENT_QUESTION_TIMEOUT_MS);
    expect(api.api_fetch).toHaveBeenCalledTimes(2);
  });

  it("独立跟踪子代理切片、子代理增量事件与多路运行输出，快照重同步触发子代理重拉", async () => {
    const store = await create_ready_store();
    const sub_events: unknown[] = [];
    const unsubscribe = store.subscribe_subagent_events("42", (event) => sub_events.push(event));

    // 1. 摘要更新面向整个侧栏，详情增量只发给对应子会话的订阅者。
    const summary = {
      id: "42",
      persona: "yuzu" as const,
      status: "running" as const,
      createdAt: 100,
      endedAt: null,
      activity: "workspace_run",
    };
    stream.change({ type: "subagents", subagents: [summary] });
    expect(store.get_subagents()).toEqual([summary]);

    const sub_entry = assistant("sub:42:assistant:1", "正在检索", "running", 101);
    stream.change({ type: "subagent_entry_upsert", subagentId: "42", entry: sub_entry });
    stream.change({
      type: "subagent_entry_upsert",
      subagentId: "99",
      entry: assistant("sub:99:assistant:1", "其他子代理", "running", 102),
    });
    const sub_metrics = {
      context: { tokens: 4096, compactable: false },
      usage: { input: 3000, output: 1096, cacheRead: 1200, cacheWrite: 0 },
      tokenSpeed: { roundId: "sub:42:prompt", tokensPerSecond: 64.25 },
    };
    stream.change({ type: "subagent_metrics", subagentId: "42", metrics: sub_metrics });
    stream.change({ type: "subagent_metrics", subagentId: "99", metrics: sub_metrics });
    stream.change({
      type: "subagent_entries_replace",
      subagentId: "42",
      entries: [assistant("sub:42:assistant:1", "已完成", "success", 101)],
    });
    expect(sub_events).toEqual([
      { type: "upsert", entry: sub_entry },
      { type: "metrics", metrics: sub_metrics },
      { type: "replace", entries: [assistant("sub:42:assistant:1", "已完成", "success", 101)] },
    ]);

    // 2. 多路运行输出按 entryId 独立并存，互不覆盖。
    stream.change({
      type: "run_output",
      runOutput: {
        "sub:42:tool:1": { entryId: "sub:42:tool:1", stdout: "a\n", stderr: "", line: "a" },
        "sub:43:tool:2": { entryId: "sub:43:tool:2", stdout: "b\n", stderr: "", line: "b" },
      },
    });
    expect(store.get_run_output()["sub:42:tool:1"]?.line).toBe("a");
    expect(store.get_run_output()["sub:43:tool:2"]?.line).toBe("b");

    // 3. 缺口触发整份快照重同步时，通知打开中的子代理视图 resync。
    sub_events.length = 0;
    api.api_get.mockResolvedValueOnce(snapshot({ revision: 99, subagents: [summary] }));
    stream.change({ type: "subagents", revision: 99, subagents: [summary] });
    await vi.waitFor(() => expect(sub_events).toEqual([{ type: "resync" }]));

    // 4. 按需拉取指定子代理快照通过 GET /api/agent/subagent 携带 id 参数。
    const sub_snapshot = {
      chatId: "test-chat",
      model: null,
      context: { tokens: 4096, compactable: false },
      usage: { input: 3000, output: 1096, cacheRead: 1200, cacheWrite: 0 },
      tokenSpeed: null,
      entries: [sub_entry],
    };
    api.api_get.mockResolvedValueOnce(sub_snapshot);
    await expect(store.read_subagent("42")).resolves.toEqual(sub_snapshot);
    expect(api.api_get).toHaveBeenLastCalledWith("/api/agent/subagent?chatId=test-chat&id=42");

    unsubscribe();
  });
});

function assistant(
  id: string,
  text: string,
  status: AgentEntryStatus,
  createdAt: number,
): Extract<AgentEntry, { kind: "assistant_message" }> {
  return { kind: "assistant_message", id, parts: [{ kind: "text", text }], status, createdAt };
}

function snapshot(overrides: Partial<AgentChatSnapshot> = {}): AgentChatSnapshot {
  return {
    chatId: "test-chat",
    revision: 0,
    state: "idle",
    model: null,
    pendingQuestion: null,
    entries: [],
    skills: [],
    inputQueue: { paused: false, canSendNow: false, items: [] },
    doing: null,
    context: { tokens: null, compactable: false },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    tokenSpeed: null,
    runOutput: {},
    subagents: [],
    completedRound: null,
    ...overrides,
  };
}

function countdown_question(id = "countdown-question"): AgentPendingQuestion {
  return {
    id,
    question: {
      prompt: "选择范围",
      options: [
        { id: "safe", label: "当前章节" },
        { id: "all", label: "全文" },
      ],
    },
  };
}
