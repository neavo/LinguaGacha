import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTokenSpeedSnapshot } from "@shared/agent";
import { AgentRoundFooter } from "./agent-round-footer";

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

  async function render_footer(user: RoundEntry): Promise<HTMLDivElement> {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () => root?.render(<AgentRoundFooter user={user} />));
    return host;
  }

  it("只展示在线且属于当前回合的实时速度，结束后改用该回合的均速", async () => {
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

    mocks.speed = { roundId: "previous", tokensPerSecond: 42.5 };
    const view = await render_footer(running_round);
    const speed = () => view.querySelector(".agent-round-footer__speed");
    expect(speed()).toBeNull();

    mocks.speed = { roundId: running_round.id, tokensPerSecond: 42.5 };
    await render_footer(running_round);
    expect(speed()).not.toBeNull();
    mocks.transport = "disconnected";
    await render_footer(running_round);
    expect(speed()).toBeNull();

    // 结算不依赖实时流，即使断线也能读取持久化均速。
    await render_footer({
      ...running_round,
      status: "success",
      endedAt: 5000,
      averageTokensPerSecond: 65.4,
    });
    expect(speed()?.textContent).toContain("65.4");
  });
});
