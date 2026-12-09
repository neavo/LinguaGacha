import { act, type JSX, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  useAgentTimelineWindow,
  type AgentConversationReadingPosition,
} from "./agent-timeline-window";

const ROUND_HEIGHT_PX = 100;
const round_ids = Array.from({ length: 20 }, (_, index) => `round-${index}`);
const round_entry_counts = round_ids.map(() => 20);

type HarnessProps = {
  active?: boolean;
  following: boolean;
  initial_reading?: AgentConversationReadingPosition | null;
  activate_follow?: (target: HTMLElement | null) => void;
  deactivate_follow?: () => void;
  on_reading_change?: (reading: AgentConversationReadingPosition) => void;
};

function TimelineWindowHarness({
  active = true,
  following,
  initial_reading = null,
  activate_follow = () => {},
  deactivate_follow = () => {},
  on_reading_change,
}: HarnessProps): JSX.Element {
  const conversation_ref = useRef<HTMLElement | null>(null);
  const timeline_window = useAgentTimelineWindow({
    active,
    initial_reading,
    round_ids,
    round_entry_counts,
    conversation_ref,
    activate_follow,
    deactivate_follow,
    scroll_to_top: (target, top) => {
      target.scrollTop = top;
    },
    ...(on_reading_change !== undefined && { on_reading_change }),
  });
  return (
    <>
      <section
        ref={conversation_ref}
        onScroll={(event) => timeline_window.handle_scroll(event.currentTarget, following)}
      >
        {timeline_window.visible_round_ids.map((id) => (
          <div key={id} data-agent-round-id={id}>
            {id}
          </div>
        ))}
      </section>
      <button
        type="button"
        data-action="jump"
        onClick={() => timeline_window.jump_to_round("round-2")}
      >
        jump
      </button>
      <button type="button" data-action="reset" onClick={() => timeline_window.reset_to_latest()}>
        reset
      </button>
    </>
  );
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** 为容器与轮次提供可控的滚动几何，使锚点测量、补偿与跳转走真实计算路径。 */
function bind_scroll_geometry(container: HTMLElement, metrics: { top: number }): void {
  Object.defineProperties(container, {
    clientHeight: { configurable: true, get: () => 200 },
    scrollHeight: {
      configurable: true,
      get: () => container.querySelectorAll("[data-agent-round-id]").length * ROUND_HEIGHT_PX,
    },
    scrollTop: {
      configurable: true,
      get: () => metrics.top,
      set: (value: number) => {
        metrics.top = Math.max(0, value);
      },
    },
  });
  container.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
  container.scrollTo = (options_or_x?: ScrollToOptions | number, y?: number) => {
    const top =
      typeof options_or_x === "number"
        ? y
        : options_or_x === undefined
          ? undefined
          : options_or_x.top;
    if (top !== undefined) metrics.top = Math.max(0, top);
  };
}

function sync_round_rects(container: HTMLElement, metrics: { top: number }): void {
  const nodes = container.querySelectorAll<HTMLElement>("[data-agent-round-id]");
  nodes.forEach((node, index) => {
    node.getBoundingClientRect = () =>
      new DOMRect(0, index * ROUND_HEIGHT_PX - metrics.top, 400, ROUND_HEIGHT_PX);
  });
}

function rendered_ids(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-agent-round-id]")].map(
    (node) => node.dataset.agentRoundId ?? "",
  );
}

async function render_window(props: HarnessProps) {
  const metrics = { top: 0 };
  await act(async () => root.render(<TimelineWindowHarness {...props} />));
  const conversation = host.querySelector("section")!;
  bind_scroll_geometry(conversation, metrics);
  sync_round_rects(conversation, metrics);
  return { conversation, metrics };
}

it("初始只挂载尾部预算，退出跟随后滚顶扩窗并保持阅读锚点", async () => {
  const { conversation, metrics } = await render_window({ following: false });
  const initial_count = rendered_ids(conversation).length;
  expect(initial_count).toBeGreaterThan(0);
  expect(initial_count).toBeLessThan(round_ids.length);

  metrics.top = 100;
  sync_round_rects(conversation, metrics);
  await act(async () => conversation.dispatchEvent(new Event("scroll", { bubbles: true })));

  const expanded_count = rendered_ids(conversation).length;
  expect(expanded_count).toBeGreaterThan(initial_count);
  expect(metrics.top).toBe(100 + (expanded_count - initial_count) * ROUND_HEIGHT_PX);
});

it("跨窗跳转围绕目标挂载有界窗口，向下滚底自动续载并可在回底时复位尾窗", async () => {
  const deactivate_follow = vi.fn();
  const { conversation, metrics } = await render_window({ following: true, deactivate_follow });
  const initial_count = rendered_ids(conversation).length;

  // 跟随最新时滚动不会误扩窗。
  await act(async () => conversation.dispatchEvent(new Event("scroll", { bubbles: true })));
  expect(rendered_ids(conversation)).toHaveLength(initial_count);

  // 跳转到早期轮次：只挂目标附近常量窗口，不展开全量 20 轮。
  await act(async () => host.querySelector<HTMLButtonElement>('[data-action="jump"]')!.click());
  expect(deactivate_follow).toHaveBeenCalledOnce();
  const jumped_ids = rendered_ids(conversation);
  expect(jumped_ids).toContain("round-2");
  expect(jumped_ids.length).toBeLessThan(round_ids.length);
  expect(jumped_ids.at(-1)).not.toBe("round-19");

  // 切换为非跟随态并向下滚近底部，自动续载后续轮次。
  await act(async () =>
    root.render(<TimelineWindowHarness following={false} deactivate_follow={deactivate_follow} />),
  );
  metrics.top = conversation.scrollHeight - conversation.clientHeight;
  sync_round_rects(conversation, metrics);
  await act(async () => conversation.dispatchEvent(new Event("scroll", { bubbles: true })));
  expect(rendered_ids(conversation).length).toBeGreaterThan(jumped_ids.length);

  // 显式复位到最新尾部窗口。
  await act(async () => host.querySelector<HTMLButtonElement>('[data-action="reset"]')!.click());
  expect(rendered_ids(conversation).at(-1)).toBe("round-19");
});

it("切工程重挂后按持久化阅读锚点恢复历史轮次与偏移，锚点失效时回落到底部跟随", async () => {
  let saved: AgentConversationReadingPosition | null = null;
  await render_window({
    following: false,
    on_reading_change: (reading) => {
      saved = reading;
    },
  });

  // 跳到 round-2 并记录轻量阅读锚点，模拟卸载后切换工程再切回。
  await act(async () => host.querySelector<HTMLButtonElement>('[data-action="jump"]')!.click());
  expect(saved).toEqual({ follow_latest: false, anchor_round_id: "round-2", offset_px: 24 });

  await act(async () => root.unmount());
  root = createRoot(host);

  const activate_follow = vi.fn();
  const restored_metrics = { top: 0 };
  // 先以非激活态挂入并绑定容器几何，再切入激活态触发首帧布局恢复，验证真实 scrollTop 还原。
  await act(async () =>
    root.render(
      <TimelineWindowHarness
        active={false}
        following={false}
        initial_reading={saved}
        activate_follow={activate_follow}
      />,
    ),
  );
  const restored_container = host.querySelector("section")!;
  bind_scroll_geometry(restored_container, restored_metrics);
  sync_round_rects(restored_container, restored_metrics);

  await act(async () =>
    root.render(
      <TimelineWindowHarness
        active
        following={false}
        initial_reading={saved}
        activate_follow={activate_follow}
      />,
    ),
  );
  expect(rendered_ids(restored_container)).toContain("round-2");
  expect(rendered_ids(restored_container).length).toBeLessThan(round_ids.length);
  expect(restored_metrics.top).toBe(ROUND_HEIGHT_PX - 24);
  expect(activate_follow).not.toHaveBeenCalled();

  // 若保存的锚点轮次在后台被裁剪删除，则自动恢复底部跟随。
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () =>
    root.render(
      <TimelineWindowHarness
        following={false}
        initial_reading={{ follow_latest: false, anchor_round_id: "missing-round", offset_px: 12 }}
        activate_follow={activate_follow}
      />,
    ),
  );
  expect(activate_follow).toHaveBeenCalledOnce();
  expect(rendered_ids(host.querySelector("section")!).at(-1)).toBe("round-19");
});
