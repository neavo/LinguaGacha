import { act, type JSX } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAgentElapsed } from "./agent-elapsed";

it("运行时逐秒更新，结束后按后端时间冻结并释放定时器", async ({ onTestFinished }) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  /** 在同一条目上切换终态，验证旧时钟释放。 */
  function ElapsedProbe({ endedAt }: { endedAt?: number }): JSX.Element {
    return <span>{useAgentElapsed(100_000, endedAt === undefined, endedAt)}</span>;
  }

  vi.useFakeTimers();
  vi.setSystemTime(105_000);

  await act(async () => root.render(<ElapsedProbe />));
  const start = host.textContent;
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(host.textContent).not.toBe(start);
  await act(async () => root.render(<ElapsedProbe endedAt={105_000} />));
  expect(host.textContent).toBe(start);
  expect(vi.getTimerCount()).toBe(0);
});
