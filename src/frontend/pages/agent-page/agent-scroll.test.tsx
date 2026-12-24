import { act, type JSX, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_SCROLL_BOTTOM_TOLERANCE_PX, useAgentFollowLatest } from "./agent-scroll";

type FollowLatestApi = ReturnType<typeof useAgentFollowLatest>;

function Probe({
  initial_following,
  on_ready,
}: {
  initial_following: boolean;
  on_ready: (api: FollowLatestApi) => void;
}): JSX.Element | null {
  const api = useAgentFollowLatest(initial_following);
  useEffect(() => {
    on_ready(api);
  }, [api, on_ready]);
  return null;
}

describe("useAgentFollowLatest", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let next_frame = 1;
  let frames = new Map<number, FrameRequestCallback>();

  beforeEach(() => {
    frames = new Map();
    next_frame = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = next_frame++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.unstubAllGlobals();
  });

  function flush_frames(): void {
    const list = [...frames.values()];
    frames.clear();
    for (const cb of list) cb(0);
  }

  function make_scroll() {
    const target = document.createElement("div");
    let top = 0;
    let height = 1_000;
    const end = () => Math.max(0, height - 400);
    Object.defineProperties(target, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (v: number) => {
          top = Math.max(0, Math.min(v, end()));
        },
      },
    });
    return {
      target,
      top: () => top,
      end,
      set_top: (v: number) => (target.scrollTop = v),
      set_height: (v: number) => (height = v),
    };
  }

  async function mount(initial_following: boolean): Promise<() => FollowLatestApi> {
    let api!: FollowLatestApi;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () =>
      root?.render(<Probe initial_following={initial_following} on_ready={(a) => (api = a)} />),
    );
    return () => api;
  }

  it("跟随时合帧归底、容差内与高度增长迟到滚动不退出跟随，离开底部取消排队跟随并支持显式激活", async () => {
    const get_api = await mount(true);
    const s = make_scroll();

    // 合帧归底
    get_api().follow_content(s.target);
    get_api().follow_content(s.target);
    expect(frames.size).toBe(1);
    flush_frames();
    expect(s.top()).toBe(s.end());

    // 高度增长后的迟到滚动事件与底部容差内滚动均保持跟随
    s.set_height(1_200);
    await act(async () => get_api().handle_scroll(s.target));
    expect(get_api().following).toBe(true);
    s.set_top(s.end() - AGENT_SCROLL_BOTTOM_TOLERANCE_PX);
    await act(async () => get_api().handle_scroll(s.target));
    expect(get_api().following).toBe(true);

    // 离开底部取消跟随和排队帧
    s.set_top(s.end() - 32);
    get_api().follow_content(s.target);
    await act(async () => get_api().handle_scroll(s.target));
    expect(get_api().following).toBe(false);
    flush_frames();
    expect(s.top()).toBe(s.end() - 32);

    // 显式重复激活立即归底且后续内容继续跟随
    await act(async () => get_api().activate(s.target));
    await act(async () => get_api().activate(s.target));
    s.set_height(1_400);
    get_api().follow_content(s.target);
    flush_frames();
    expect(get_api().following).toBe(true);
    expect(s.top()).toBe(s.end());

    // 空目标激活清除旧视口方向基线，切换到更短的新视口时首次滚动不误判上滚退出跟随
    await act(async () => get_api().activate(null));
    const next_view = make_scroll();
    next_view.set_height(600);
    next_view.set_top(100);
    await act(async () => get_api().handle_scroll(next_view.target));
    expect(get_api().following).toBe(true);
  });

  it("卸载时取消尚未执行的跟随帧", async () => {
    const get_api = await mount(true);
    const s = make_scroll();
    get_api().follow_content(s.target);
    expect(frames.size).toBe(1);
    await act(async () => root?.unmount());
    root = null;
    flush_frames();
    expect(s.top()).toBe(0);
  });
});
