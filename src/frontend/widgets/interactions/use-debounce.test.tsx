import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INPUT_QUERY_DEBOUNCE_MS,
  useDebouncedCallback,
  useDebouncedValue,
} from "@frontend/widgets/interactions/use-debounce";

describe("useDebounce", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
  });

  function mount(render_node: () => React.JSX.Element) {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    return act(async () => root?.render(render_node()));
  }

  it("useDebouncedValue 在窗口结束前保持旧值、结束后发布最新输入", async () => {
    vi.useFakeTimers();
    const values: string[] = [];
    function ValueProbe({ value }: { value: string }) {
      const debounced = useDebouncedValue(value);
      useEffect(() => void values.push(debounced), [debounced]);
      return null;
    }

    await mount(() => <ValueProbe value="初始" />);
    await mount(() => <ValueProbe value="新输入" />);
    await act(async () => vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS - 1));
    expect(values).toEqual(["初始"]);
    await act(async () => vi.advanceTimersByTime(1));
    expect(values).toEqual(["初始", "新输入"]);
  });

  it("useDebouncedCallback 合并窗口内调用，flush 立即执行并清空计时器", async () => {
    vi.useFakeTimers();
    const runs: string[] = [];
    let api!: ReturnType<typeof useDebouncedCallback<[value: string]>>;
    function CallbackProbe() {
      api = useDebouncedCallback((value: string) => void runs.push(value));
      return null;
    }

    await mount(() => <CallbackProbe />);
    await act(async () => {
      api.schedule("第一次");
      api.schedule("第二次");
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    expect(runs).toEqual(["第二次"]);

    await act(async () => {
      api.schedule("立刻执行");
      api.flush();
      vi.advanceTimersByTime(INPUT_QUERY_DEBOUNCE_MS);
    });
    expect(runs).toEqual(["第二次", "立刻执行"]);
  });
});
