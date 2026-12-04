import { act, type JSX, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useAgentTimelineWindow } from "./agent-timeline-window";

const round_ids = Array.from({ length: 20 }, (_, index) => `round-${index}`);
const round_entry_counts = round_ids.map(() => 20);

function TimelineWindowHarness({
  follow_latest,
  deactivate_follow,
}: {
  follow_latest: boolean;
  deactivate_follow: () => void;
}): JSX.Element {
  const conversation_ref = useRef<HTMLElement | null>(null);
  const window = useAgentTimelineWindow({
    follow_latest,
    round_ids,
    round_entry_counts,
    conversation_ref,
    deactivate_follow,
  });
  return (
    <>
      <section
        ref={conversation_ref}
        onScroll={(event) => window.handle_scroll(event.currentTarget)}
      >
        {window.visible_round_ids.map((id) => (
          <div key={id} data-agent-round-id={id}>
            {id}
          </div>
        ))}
      </section>
      <button type="button" onClick={() => window.jump_to_round("round-1")}>
        jump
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

/** 挂载窗口，并只模拟锚点补偿与跳转所需的滚动几何。 */
async function render_window(follow_latest: boolean, deactivate_follow = vi.fn()) {
  await act(async () =>
    root.render(
      <TimelineWindowHarness follow_latest={follow_latest} deactivate_follow={deactivate_follow} />,
    ),
  );
  const conversation = host.querySelector("section")!;
  const metrics = { top: 0 };
  Object.defineProperties(conversation, {
    clientHeight: { configurable: true, get: () => 200 },
    scrollHeight: {
      configurable: true,
      get: () => conversation.querySelectorAll("[data-agent-round-id]").length * 100,
    },
    scrollTop: {
      configurable: true,
      get: () => metrics.top,
      set: (value: number) => {
        metrics.top = value;
      },
    },
  });
  conversation.scrollTo = (options_or_x?: ScrollToOptions | number, y?: number) => {
    const top =
      typeof options_or_x === "number"
        ? y
        : options_or_x === undefined
          ? undefined
          : options_or_x.top;
    if (top !== undefined) metrics.top = top;
  };
  return { conversation, metrics, deactivate_follow };
}

it("初始只挂载尾部预算，退出跟随后滚顶扩窗并保持阅读锚点", async () => {
  const { conversation, metrics } = await render_window(false);
  const initial_count = conversation.querySelectorAll("[data-agent-round-id]").length;
  expect(initial_count).toBeGreaterThan(0);
  expect(initial_count).toBeLessThan(round_ids.length);

  metrics.top = 100;
  await act(async () => conversation.dispatchEvent(new Event("scroll", { bubbles: true })));

  const expanded_count = conversation.querySelectorAll("[data-agent-round-id]").length;
  expect(expanded_count).toBeGreaterThan(initial_count);
  expect(metrics.top).toBe(100 + (expanded_count - initial_count) * 100);
});

it("跟随最新时不误展开，跨窗跳转会挂载目标轮次", async () => {
  const deactivate_follow = vi.fn();
  const { conversation } = await render_window(true, deactivate_follow);
  const initial_count = conversation.querySelectorAll("[data-agent-round-id]").length;
  await act(async () => conversation.dispatchEvent(new Event("scroll", { bubbles: true })));
  expect(conversation.querySelectorAll("[data-agent-round-id]")).toHaveLength(initial_count);

  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(deactivate_follow).toHaveBeenCalledOnce();
  expect(conversation.querySelector('[data-agent-round-id="round-1"]')).not.toBeNull();
});
