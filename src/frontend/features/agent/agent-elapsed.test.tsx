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

  async function render_probe(props: Parameters<typeof ElapsedProbe>[0]): Promise<string> {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () => root?.render(<ElapsedProbe {...props} />));
    return host.textContent ?? "";
  }

  it("运行中逐秒推进并格式化分时进位，终态按结束时间冻结并释放定时器，倒流时间夹紧至 0s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(105_000);

    expect(await render_probe({ started_at: 100_000, running: true })).toBe("5s");
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(host?.textContent).toBe("1m 05s");
    await act(async () => vi.advanceTimersByTime(3_540_000));
    expect(host?.textContent).toBe("1h 00m 05s");

    expect(await render_probe({ started_at: 100_000, running: false, ended_at: 108_400 })).toBe(
      "8s",
    );
    expect(vi.getTimerCount()).toBe(0);

    expect(await render_probe({ started_at: 100_000, running: false, ended_at: 90_000 })).toBe(
      "0s",
    );
    expect(await render_probe({ started_at: 100_000, running: false })).toBe("0s");
  });
});
