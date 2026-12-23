import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTokenSpeedSnapshot } from "@shared/agent";
import { AgentRoundFooter, AgentRoundSpeed } from "./agent-round-footer";

const mocks = vi.hoisted(() => ({
  transport: "ready" as "ready" | "disconnected" | "restoring" | "restore_failed",
  speed: null as AgentTokenSpeedSnapshot,
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${Object.values(params).join(",")}` : key,
  }),
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", () => ({
  useAgentControls: () => ({ transport: mocks.transport }),
  useAgentTokenSpeed: () => mocks.speed,
}));

type RoundEntry = Extract<AgentEntry, { kind: "user_message"; delivery: "round" }>;

describe("AgentRoundFooter", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
    mocks.transport = "ready";
    mocks.speed = null;
  });

  async function render_footer(user: RoundEntry, live_speed?: ReactNode): Promise<HTMLDivElement> {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () => root?.render(<AgentRoundFooter user={user} live_speed={live_speed} />));
    return host;
  }

  it("运行态按主会话或注入速度订阅显示实时速率、断线时隐藏，终态按均速有无控制分隔符", async () => {
    const running_round: RoundEntry = {
      kind: "user_message",
      id: "round-1",
      delivery: "round",
      text: "执行任务",
      createdAt: 1000,
      status: "running",
      endedAt: null,
      averageTokensPerSecond: null,
    };

    // 1. 主会话运行态匹配回合 ID 时展示实时速度，断线立即隐藏。
    mocks.speed = { roundId: "round-1", tokensPerSecond: 42.5 };
    const view = await render_footer(running_round);
    expect(view.querySelector(".agent-round-footer__speed")?.textContent).toContain("42.50 T/S");

    mocks.transport = "disconnected";
    await render_footer(running_round);
    expect(view.querySelector(".agent-round-footer__speed")).toBeNull();

    // 2. 传入自定义 live_speed（如子代理局部订阅）时替代主会话订阅。
    mocks.transport = "ready";
    await render_footer(running_round, <AgentRoundSpeed speed={99.1} />);
    expect(view.querySelector(".agent-round-footer__speed")?.textContent).toContain("99.10 T/S");

    // 3. 终态展示均速；均速为 null 时连同分隔符一起省略。
    await render_footer({
      ...running_round,
      status: "success",
      endedAt: 5000,
      averageTokensPerSecond: 65.4,
    });
    expect(view.querySelector(".agent-round-footer__speed")?.textContent).toContain("65.40 T/S");

    await render_footer({
      ...running_round,
      status: "stopped",
      endedAt: 5000,
      averageTokensPerSecond: null,
    });
    expect(view.querySelector(".agent-round-footer__speed")).toBeNull();
  });
});
