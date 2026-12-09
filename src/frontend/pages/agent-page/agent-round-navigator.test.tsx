import { act, useRef, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentEntryStatus } from "@shared/agent";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import { AgentChatStore } from "@frontend/app/session/agent/agent-chat-store";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentRoundNavigator } from "./agent-round-navigator";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const make_round = (
  id: string,
  text: string,
  status: AgentEntryStatus = "success",
): AgentEntry => ({
  kind: "user_message",
  delivery: "round",
  id,
  text,
  status,
  createdAt: 1_000,
  endedAt: status === "running" ? null : 2_000,
  averageTokensPerSecond: null,
});

const make_assistant = (
  id: string,
  parts: Extract<AgentEntry, { kind: "assistant_message" }>["parts"],
  status: AgentEntryStatus = "success",
): AgentEntry => ({ kind: "assistant_message", id, parts, status, createdAt: 1_200 });

function install_geometry(
  container: HTMLElement,
  round_ids: readonly string[],
  scroll_top: number,
  round_height = 200,
) {
  const viewport = 500;
  const total = round_ids.length * round_height;
  let top = scroll_top;
  Object.defineProperties(container, {
    scrollHeight: { configurable: true, get: () => total },
    clientHeight: { configurable: true, get: () => viewport },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.max(0, Math.min(v, Math.max(0, total - viewport)));
      },
    },
  });
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, viewport);
  for (const [idx, id] of round_ids.entries()) {
    const el = container.querySelector<HTMLElement>(`[data-agent-round-id="${id}"]`);
    if (el)
      el.getBoundingClientRect = () => new DOMRect(0, idx * round_height - top, 760, round_height);
  }
  return { set_top: (v: number) => (container.scrollTop = v) };
}

function Harness({
  store,
  round_ids,
  on_jump,
  on_ready,
}: {
  store: AgentChatStore;
  round_ids: readonly string[];
  on_jump: (id: string) => void;
  on_ready: (el: HTMLElement | null) => void;
}): JSX.Element {
  const ref = useRef<HTMLElement | null>(null);
  return (
    <AgentChatStoreContext.Provider value={store}>
      <TooltipProvider delay={0}>
        <div className="agent-page">
          <section
            ref={(node) => {
              ref.current = node;
              on_ready(node);
            }}
            className="agent-page__conversation"
          >
            <div>
              {round_ids.map((id) => (
                <div key={id} data-agent-round-id={id} />
              ))}
            </div>
          </section>
          <AgentRoundNavigator active conversation_ref={ref} on_jump={on_jump} />
        </div>
      </TooltipProvider>
    </AgentChatStoreContext.Provider>
  );
}

describe("AgentRoundNavigator", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  let store: AgentChatStore;
  let conversation: HTMLElement | null = null;
  const on_jump = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    store = new AgentChatStore(window.localStorage, () => {});
    conversation = null;
    on_jump.mockReset();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function render_entries(entries: readonly AgentEntry[]): Promise<HTMLDivElement> {
    if (!host) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () => {
      store.timeline.replace(entries);
      store.timeline.notify();
      root?.render(
        <Harness
          store={store}
          round_ids={store.timeline.read().roundIds}
          on_jump={on_jump}
          on_ready={(el) => (conversation = el)}
        />,
      );
    });
    return host;
  }

  it("少于两轮隐藏且插话不建点，悬停展示规范化双块预览并支持实时更新、点击跳转随滚推进", async () => {
    const steer: AgentEntry = {
      kind: "user_message",
      delivery: "steer",
      id: "s1",
      text: "中途插话",
      status: "success",
      createdAt: 1_500,
      endedAt: 1_500,
    };
    const view = await render_entries([
      make_round("r1", "\n第一行\n\n  第二行需求\n"),
      steer,
      make_assistant("a1-text", [
        {
          kind: "text",
          text: "### 标题\n\n- **重点** [文档](https://example.com)\n|步骤|结果|\n|---|---|\n|导入|`ok`|",
        },
      ]),
      make_assistant("a1-think", [{ kind: "thinking", text: "内部思考" }]),
    ]);
    expect(view.querySelector(".agent-round-nav")).toBeNull();

    await render_entries([
      make_round("r1", "\n第一行\n\n  第二行需求\n"),
      steer,
      make_assistant("a1-text", [
        {
          kind: "text",
          text: "### 标题\n\n- **重点** [文档](https://example.com)\n|步骤|结果|\n|---|---|\n|导入|`ok`|",
        },
      ]),
      make_assistant("a1-think", [{ kind: "thinking", text: "内部思考" }]),
      make_round("r2", "", "running"),
    ]);
    const items = [...view.querySelectorAll<HTMLButtonElement>(".agent-round-nav__item")];
    expect(items.map((i) => i.dataset.roundId)).toEqual(["r1", "r2"]);

    // 悬停预览清洗 Markdown/合并换行并回退空正文与运行中状态
    const hover = (el: HTMLElement) =>
      act(async () => {
        el.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, clientX: 12, clientY: 12 }),
        );
        el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, clientX: 12, clientY: 12 }));
        vi.runAllTimers();
      });
    await hover(items[0]!);
    expect(document.querySelector(".agent-round-nav__user")?.textContent).toBe(
      "第一行 ↵ 第二行需求",
    );
    expect(document.querySelector(".agent-round-nav__assistant")?.textContent).toBe(
      "标题 ↵ 重点 文档 ↵ 步骤 结果 ↵ 导入 ok",
    );
    await act(async () => {
      store.timeline.update([make_assistant("a1-think", [{ kind: "text", text: "新回复" }])]);
      store.timeline.notify();
    });
    expect(document.querySelector(".agent-round-nav__assistant")?.textContent).toBe("新回复");

    await hover(items[1]!);
    expect(document.querySelector(".agent-round-nav__user")?.textContent).toBe(
      "agent_page.round.no_message_text",
    );
    expect(document.querySelector(".agent-round-nav__assistant")?.textContent).toBe(
      "agent_page.status.running",
    );

    // 点击圆点跳转且激活态随滚动推进
    const scroll = install_geometry(conversation!, ["r1", "r2"], 400, 400);
    await act(async () => {
      conversation!.dispatchEvent(new Event("scroll"));
      vi.runAllTimers();
    });
    expect(items[1]!.dataset.active).toBe("true");
    await act(async () => items[0]!.click());
    expect(on_jump).toHaveBeenCalledWith("r1");
    scroll.set_top(0);
    await act(async () => {
      conversation!.dispatchEvent(new Event("scroll"));
      vi.runAllTimers();
    });
    expect(items[0]!.dataset.active).toBe("true");
  });

  it("超过 11 轮建立 5+1+5 滞后滑动窗口，窗内滚动稳定、触边推移复用激活节点并贴底补齐", async () => {
    const entries: AgentEntry[] = [];
    const ids: string[] = [];
    for (let i = 1; i <= 30; i++) {
      ids.push(`r${i}`);
      entries.push(
        make_round(`r${i}`, `第 ${i} 轮`),
        make_assistant(`a${i}`, [{ kind: "text", text: `答 ${i}` }]),
      );
    }
    const view = await render_entries(entries);
    const scroll = install_geometry(conversation!, ids, 2_800);
    const sync_scroll = async (top?: number) => {
      if (top !== undefined) scroll.set_top(top);
      await act(async () => {
        conversation!.dispatchEvent(new Event("scroll"));
        vi.runAllTimers();
      });
    };
    const read_win = () => {
      const items = [...view.querySelectorAll<HTMLButtonElement>(".agent-round-nav__item")];
      return {
        ids: items.map((i) => i.dataset.roundId),
        active: items.find((i) => i.dataset.active === "true")?.dataset.roundId,
      };
    };

    await sync_scroll();
    expect(read_win()).toEqual({
      ids: ["r10", "r11", "r12", "r13", "r14", "r15", "r16", "r17", "r18", "r19", "r20"],
      active: "r15",
    });

    await sync_scroll(2_200);
    expect(read_win()).toEqual({
      ids: ["r10", "r11", "r12", "r13", "r14", "r15", "r16", "r17", "r18", "r19", "r20"],
      active: "r12",
    });

    const active_slot = view.querySelector('.agent-round-nav__item[data-active="true"]');
    await sync_scroll(1_800);
    expect(read_win()).toEqual({
      ids: ["r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15", "r16", "r17", "r18"],
      active: "r10",
    });
    expect(view.querySelector('.agent-round-nav__item[data-active="true"]')).toBe(active_slot);

    await sync_scroll(6_000);
    expect(read_win()).toEqual({
      ids: ["r20", "r21", "r22", "r23", "r24", "r25", "r26", "r27", "r28", "r29", "r30"],
      active: "r30",
    });
  });
});
