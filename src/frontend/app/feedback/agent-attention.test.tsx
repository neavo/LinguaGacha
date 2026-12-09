import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create_text_resolver } from "@shared/i18n";
import type { AgentChatStatus, AgentEntry, AgentPendingDecision } from "@shared/agent";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import {
  AgentChatStore,
  type AgentCommand,
  type AgentTransportState,
} from "@frontend/app/session/agent/agent-chat-store";

type MockSession = {
  chatId: string | null;
  state: AgentChatStatus;
  transport: AgentTransportState;
  command: AgentCommand;
  pendingDecision: AgentPendingDecision | null;
  entries: AgentEntry[];
};

const agent_mock = vi.hoisted(() => ({
  session: null as unknown as MockSession,
  request_user_attention: vi.fn(async () => undefined),
}));

vi.mock("@frontend/app/session/agent/agent-chat-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/session/agent/agent-chat-context")>()),
  useAgentChatId: () => agent_mock.session.chatId,
  useAgentControls: () => agent_mock.session,
}));
vi.mock("./desktop-attention", () => ({
  request_user_attention: agent_mock.request_user_attention,
}));

import { AgentAttention } from "@frontend/app/feedback/agent-attention";

describe("AgentAttention", () => {
  const t = create_text_resolver("zh-CN");
  let store: AgentChatStore;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    store = new AgentChatStore(window.localStorage, () => {});
    agent_mock.request_user_attention.mockReset();
    agent_mock.session = create_session();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render_attention = (overrides?: Partial<MockSession>) => {
    if (overrides) agent_mock.session = create_session(overrides);
    return act(async () => {
      store.timeline.replace(agent_mock.session.entries);
      store.timeline.notify();
      root.render(
        <LocaleProvider locale="zh-CN">
          <AgentChatStoreContext value={store}>
            <AgentAttention project_name="Story" />
          </AgentChatStoreContext>
        </LocaleProvider>,
      );
    });
  };

  it("待决事项按身份与会话去重，快照重建与普通命令往返不重发", async () => {
    await render_attention();
    await render_attention({ pendingDecision: make_decision("question", "call-1") });
    expect(agent_mock.request_user_attention).toHaveBeenCalledExactlyOnceWith({
      title: `Story · ${t("agent_page.status.question")}`,
      body: "请选择下一步",
    });

    // 同身份重建或命令往返不重复提醒。
    await render_attention({ pendingDecision: make_decision("question", "call-1") });
    await render_attention({
      command: "queue_update",
      pendingDecision: make_decision("question", "call-1"),
    });
    await render_attention({ command: null, pendingDecision: make_decision("question", "call-1") });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(1);

    // 新身份审批与切换会话隔离待决身份（且不误报新会话的历史终态）。
    await render_attention({ pendingDecision: make_decision("write_approval", "call-2") });
    expect(agent_mock.request_user_attention).toHaveBeenLastCalledWith({
      title: `Story · ${t("agent_page.status.question")}`,
      body: `${t("agent_page.approval.title")} · ${t("agent_page.approval.summary.files", { count: "2" })}`,
    });
    await render_attention({
      chatId: "chat-b",
      state: "idle",
      pendingDecision: make_decision("write_approval", "call-2"),
      entries: [round_entry("success")],
    });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(3);
  });

  it("不可交互期间延迟提醒，解决后不补发，断线重连保留去重", async () => {
    await render_attention({
      transport: "restoring",
      pendingDecision: make_decision("question", "call-restore"),
    });
    expect(agent_mock.request_user_attention).not.toHaveBeenCalled();

    await render_attention({
      transport: "ready",
      pendingDecision: make_decision("question", "call-restore"),
    });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(1);

    await render_attention({
      transport: "disconnected",
      pendingDecision: make_decision("question", "call-restore"),
    });
    await render_attention({
      transport: "ready",
      pendingDecision: make_decision("question", "call-restore"),
    });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(1);

    // 命令期间短暂出现并解决的待决事项不补发。
    await render_attention({
      command: "send",
      pendingDecision: make_decision("write_approval", "call-ephemeral"),
    });
    await render_attention({ command: null, pendingDecision: null });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(1);
  });

  it("本会话运行结束按终态提醒一次，历史终态与停止态不误报", async () => {
    const reply: AgentEntry = {
      kind: "assistant_message",
      id: "reply",
      parts: [{ kind: "text", text: "**回复**" }],
      status: "success",
      createdAt: 2,
    };

    // 首次挂载已存在历史终态不提醒。
    await render_attention({ state: "idle", entries: [round_entry("success"), reply] });
    expect(agent_mock.request_user_attention).not.toHaveBeenCalled();

    // 运行 -> 断线终态延迟 -> 恢复后提醒一次。
    await render_attention({ state: "running", entries: [round_entry("running")] });
    await render_attention({
      state: "idle",
      transport: "disconnected",
      entries: [round_entry("success"), reply],
    });
    expect(agent_mock.request_user_attention).not.toHaveBeenCalled();
    await render_attention({ state: "idle", entries: [round_entry("success"), reply] });
    await render_attention({ state: "idle", entries: [round_entry("success"), reply] });
    expect(agent_mock.request_user_attention).toHaveBeenCalledExactlyOnceWith({
      title: `Story · ${t("agent_page.status.success")}`,
      body: "回复",
    });

    // 运行 -> 错误提醒；运行 -> 停止不提醒。
    await render_attention({ state: "running", entries: [round_entry("running")] });
    await render_attention({ state: "idle", entries: [round_entry("error"), reply] });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(2);
    expect(agent_mock.request_user_attention).toHaveBeenLastCalledWith({
      title: `Story · ${t("agent_page.status.error")}`,
      body: "任务",
    });

    await render_attention({ state: "running", entries: [round_entry("running")] });
    await render_attention({ state: "stopping", entries: [round_entry("stopped"), reply] });
    await render_attention({ state: "idle", entries: [round_entry("stopped"), reply] });
    expect(agent_mock.request_user_attention).toHaveBeenCalledTimes(2);
  });
});

function create_session(overrides: Partial<MockSession> = {}): MockSession {
  return {
    chatId: "chat-1",
    state: "idle",
    transport: "ready",
    command: null,
    pendingDecision: null,
    entries: [],
    ...overrides,
  };
}

function make_decision(kind: AgentPendingDecision["kind"], id: string): AgentPendingDecision {
  if (kind === "question") {
    return {
      kind: "question",
      id,
      question: { prompt: "请选择下一步", options: [{ id: "opt-1", label: "继续" }] },
    };
  }
  return {
    kind: "write_approval",
    id,
    summary: {
      items: 0,
      glossary: 0,
      textPreserve: 0,
      preReplacement: 0,
      postReplacement: 0,
      prompts: 0,
      knowledge: 0,
      files: 2,
    },
  };
}

function round_entry(status: AgentEntry["status"]): AgentEntry {
  return {
    kind: "user_message",
    id: `round-${status}`,
    delivery: "round",
    averageTokensPerSecond: null,
    text: "任务",
    status,
    createdAt: 1,
    endedAt: status === "running" ? null : 2,
  };
}
