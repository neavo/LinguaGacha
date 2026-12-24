import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentElapsed } from "./agent-elapsed";

/** 测试探针组件：将 `useAgentElapsed` 返回的格式化文本直接输出到 DOM。 */
function ElapsedProbe(props: {
  started_at: number;
  running: boolean;
  ended_at?: number;
}): JSX.Element {
  return <span>{useAgentElapsed(props.started_at, props.running, props.ended_at)}</span>;
}

describe("useAgentElapsed", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
    vi.useRealTimers();
  });

  /** 同一条目从运行切换到终态。 */
  async function render_probe(props: Parameters<typeof ElapsedProbe>[0]): Promise<string> {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () => root?.render(<ElapsedProbe {...props} />));
    return host.textContent ?? "";
  }

  it("运行时逐秒更新，结束后按后端时间冻结并释放定时器", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(105_000);

    const start = await render_probe({ started_at: 100_000, running: true });
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(host?.textContent).not.toBe(start);

    expect(await render_probe({ started_at: 100_000, running: false, ended_at: 105_000 })).toBe(
      start,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
