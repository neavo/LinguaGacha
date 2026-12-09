import { act, createRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITHUB_REPOSITORY_URL } from "@shared/update/release-update";
import {
  AppearanceContext,
  type AppearanceContextValue,
} from "@frontend/app/appearance/appearance-context";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { BatchTaskSessionContext } from "@frontend/app/session/batch-task/batch-task-session-context";
import type { BatchTask } from "@frontend/app/session/batch-task/use-batch-task";
import { create_desktop_bridge_api_mock } from "../../../../test/desktop-bridge-mock";
import { AgentMascot } from "./agent-mascot";
import {
  MASCOT_ROUTINE_PROFILES,
  MASCOT_TIMING,
  reset_session_mascot_tips_for_tests,
} from "./lingua-mascot-state";

const APPEARANCE_FIXTURE: AppearanceContextValue = {
  theme_preference: "light",
  resolved_theme: "light",
  font_preference: "lg-base",
  font_size_preference: "normal",
  set_font_size_preference: () => {},
  set_theme_preference: () => {},
  set_font_preference: () => {},
};

const IDLE_BATCH_FIXTURE = { metrics: { kind: null } } as BatchTask;

const ALL_CONFIGURED_TIP_CONTEXT = { search_model: false, media_model: false };

const BASE_PROPS: ComponentProps<typeof AgentMascot> = {
  active: true,
  agent_running: false,
  chat_running: false,
  attention: false,
  has_error: false,
  has_queue: false,
  restoring: false,
  tip_context: ALL_CONFIGURED_TIP_CONTEXT,
  completed_round_id: null,
  exported_round_id: null,
};

/** 派发兼容 jsdom 的主键指针事件，模拟点击、拖拽与抛掷手势。 */
function dispatch_primary_pointer(
  target: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  coords: Readonly<{ clientX?: number; clientY?: number }> = {},
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: coords.clientX ?? 0,
    clientY: coords.clientY ?? 0,
  });
  Object.defineProperty(event, "isPrimary", { value: true });
  Object.defineProperty(event, "pointerId", { value: 1 });
  target.dispatchEvent(event);
}

/** 为 jsdom 注入固定横轨尺寸以驱动自主走动步进，返回恢复函数。 */
function stub_mascot_rail_rect(width = 456): () => void {
  const original_rect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
    if (this.classList.contains("agent-mascot-rail")) {
      return new DOMRect(0, 420, width, 0);
    }
    return original_rect.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original_rect;
  };
}

describe("AgentMascot", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    reset_session_mascot_tips_for_tests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    reset_session_mascot_tips_for_tests();
    window.localStorage.clear();
  });

  function render_mascot(
    overrides: Partial<ComponentProps<typeof AgentMascot>> = {},
    target_root: Root = root,
  ): void {
    act(() => {
      target_root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext.Provider value={APPEARANCE_FIXTURE}>
            <BatchTaskSessionContext.Provider value={IDLE_BATCH_FIXTURE}>
              <AgentMascot {...BASE_PROPS} {...overrides} />
            </BatchTaskSessionContext.Provider>
          </AppearanceContext.Provider>
        </LocaleProvider>,
      );
    });
  }

  it("单点摸头弹出开心台词并在 3 秒到期同步收起，连戳 3 次切换为 pout 并弹出炸毛台词", () => {
    vi.useFakeTimers();
    render_mascot();

    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    expect(mascot.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    act(() => {
      dispatch_primary_pointer(mascot, "pointerdown");
      dispatch_primary_pointer(mascot, "pointerup");
    });
    expect(mascot.dataset.pose).toBe("happy");
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.HAPPY_DURATION_MS + 10);
    });
    expect(mascot.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    act(() => {
      for (let i = 0; i < MASCOT_TIMING.POKE_COMBO_POUT_COUNT; i++) {
        dispatch_primary_pointer(mascot, "pointerdown");
        dispatch_primary_pointer(mascot, "pointerup");
      }
    });
    expect(mascot.dataset.pose).toBe("pout");
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();
  });

  it("仅在轮次真正成功结束时弹出庆祝台词，并与庆祝态保持一致直到下一次切换", () => {
    vi.useFakeTimers();
    render_mascot({ agent_running: true, completed_round_id: null });
    // 手动停止或失败时 completed_round_id 仍为空，不应弹出庆祝气泡。
    render_mascot({ agent_running: false, completed_round_id: null });
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    render_mascot({ agent_running: true, completed_round_id: null });
    render_mascot({ agent_running: false, completed_round_id: "round-1" });
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

    // 庆祝台词与庆祝姿态同寿命，长时间停留不会提前消失，直到新任务开始才收起。
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(container.querySelector<HTMLDivElement>(".agent-mascot")?.dataset.pose).toBe("happy");
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

    render_mascot({ agent_running: true, completed_round_id: "round-1" });
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();
  });

  it("模型未配置时首次发消息弹出小 Tip，悬停保活、10 秒自动消失且本会话不重复", () => {
    vi.useFakeTimers();
    const search_only = { search_model: true, media_model: false };
    render_mascot({ tip_context: search_only, chat_running: false });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    // 首次发消息进入运行态，弹出小 Tip。
    render_mascot({ tip_context: search_only, agent_running: true, chat_running: true });
    const tip = container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--tip")!;
    expect(tip.textContent).toBeTruthy();

    // 悬停期间暂停倒计时，不会在 10 秒时消失。
    act(() => {
      vi.advanceTimersByTime(5_000);
      tip.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(container.querySelector(".agent-mascot-bubble--tip")).not.toBeNull();

    // 移开鼠标后走完剩余时长自动收起。
    act(() => {
      tip.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(5_100);
    });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    // 本会话再次发消息不再重复弹出同一条小 Tip。
    render_mascot({ tip_context: search_only, agent_running: false, chat_running: false });
    render_mascot({ tip_context: search_only, agent_running: true, chat_running: true });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();
  });

  it("点击小 Tip 立即收起并跳转模型页；条件失效后自动收起且已配置时不弹出", () => {
    const on_open_model_settings = vi.fn();
    const media_only = { search_model: false, media_model: true };
    const search_only = { search_model: true, media_model: false };

    render_mascot({ chat_running: false });
    render_mascot({ agent_running: true, chat_running: true });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    render_mascot({ tip_context: media_only, chat_running: false });
    render_mascot({ tip_context: media_only, agent_running: true, chat_running: true });
    expect(container.querySelector(".agent-mascot-bubble--tip")).not.toBeNull();

    // 配置完成导致当前 Tip 条件失效时，气泡立即收起。
    render_mascot({ agent_running: true, chat_running: true });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    render_mascot({ tip_context: search_only, chat_running: false, on_open_model_settings });
    render_mascot({
      tip_context: search_only,
      agent_running: true,
      chat_running: true,
      on_open_model_settings,
    });
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--tip")!.click());
    expect(on_open_model_settings).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();
  });

  it("导出后在同一气泡展示庆祝与点星提示，运行或待决策时隐藏，取消后保留气泡", () => {
    render_mascot();
    render_mascot({ exported_round_id: "export-1" });

    const bubble = container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!;
    expect(bubble.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();
    expect(bubble.querySelector(".agent-mascot-bubble__action")?.textContent).toBeTruthy();

    // 运行中与待决策时点星气泡暂时退让，空闲后恢复。
    render_mascot({ exported_round_id: "export-1", agent_running: true });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    render_mascot({ exported_round_id: "export-1", attention: true });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    render_mascot({ exported_round_id: "export-1" });

    const restored = container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!;
    act(() => restored.click());
    expect(document.querySelector('[data-slot="alert-dialog-content"][data-open]')).not.toBeNull();
    act(() =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click(),
    );
    expect(container.querySelector(".agent-mascot-bubble--action")).not.toBeNull();
  });

  it.each([
    ["不再提醒", "secondary", []],
    ["跳转到 GitHub", "primary", [[GITHUB_REPOSITORY_URL]]],
  ] as const)("点星弹窗选择「%s」后永久隐藏，重新挂载不再出现", async (_label, action, links) => {
    const open_external_url = vi.fn(async () => undefined);
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { openExternalUrl: open_external_url } }),
    );
    render_mascot({ exported_round_id: "export-1" });
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(`[data-slot="alert-dialog-${action}-action"]`)!
        .click(),
    );
    expect(open_external_url.mock.calls).toEqual(links);
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();

    act(() => root.render(null));
    render_mascot({ exported_round_id: "export-1" });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
  });

  it("队列展开时按队列顶边相对操作区顶边距离抬升停靠，收起后复位", () => {
    const queue_el = document.createElement("div");
    const op_el = document.createElement("div");
    container.append(queue_el, op_el);
    queue_el.getBoundingClientRect = () => new DOMRect(0, 120, 400, 48);
    op_el.getBoundingClientRect = () => new DOMRect(0, 180, 400, 100);

    const queue_ref = createRef<HTMLDivElement>();
    queue_ref.current = queue_el;
    const op_root = createRoot(op_el);

    try {
      render_mascot({ has_queue: true, queue_ref }, op_root);
      const rail = op_el.querySelector<HTMLDivElement>(".agent-mascot-rail")!;
      expect(rail.dataset.docked).toBe("queue");
      expect(rail.style.getPropertyValue("--mascot-dock-lift")).toBe("60px");

      render_mascot({ has_queue: false, queue_ref }, op_root);
      expect(rail.dataset.docked).toBeUndefined();
      expect(rail.style.getPropertyValue("--mascot-dock-lift")).toBe("");
    } finally {
      act(() => op_root.unmount());
    }
  });

  it("贴地普通挪位直接安静停稳，贴地用力横甩撞壁弹回弹出「哎呀」台词，大力抛摔进入眩晕", () => {
    vi.useFakeTimers();
    const page = document.createElement("div");
    page.className = "agent-page";
    page.getBoundingClientRect = () => new DOMRect(0, 0, 500, 600);
    container.appendChild(page);
    const page_root = createRoot(page);

    try {
      render_mascot({}, page_root);
      const rail = page.querySelector<HTMLDivElement>(".agent-mascot-rail")!;
      const mascot = page.querySelector<HTMLDivElement>(".agent-mascot")!;
      rail.getBoundingClientRect = () => new DOMRect(0, 420, 456, 0);

      // 1. 普通贴地拖到右侧新位置：速度未达甩出门槛，松手即稳稳落定且无多余气泡。
      act(() => {
        dispatch_primary_pointer(mascot, "pointerdown", { clientX: 20, clientY: 420 });
        vi.advanceTimersByTime(60);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 50, clientY: 420 });
        vi.advanceTimersByTime(60);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 80, clientY: 420 });
        dispatch_primary_pointer(mascot, "pointerup", { clientX: 80, clientY: 420 });
      });
      expect(mascot.dataset.pose).toBe("idle");
      expect(page.querySelector(".agent-mascot-bubble")).toBeNull();

      // 2. 先拖到横轨内侧停稳，再向左用力横甩撞左侧壁反弹（缩放后 vx ≈ -812 px/s）：不晕但弹轻撞台词。
      act(() => {
        dispatch_primary_pointer(mascot, "pointerdown", { clientX: 20, clientY: 420 });
        vi.advanceTimersByTime(40);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 100, clientY: 420 });
        vi.advanceTimersByTime(100);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 100, clientY: 420 });
        vi.advanceTimersByTime(20);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 75, clientY: 420 });
        vi.advanceTimersByTime(20);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 50, clientY: 420 });
        dispatch_primary_pointer(mascot, "pointerup", { clientX: 50, clientY: 420 });
      });
      expect(mascot.dataset.pose).toBe("dragging");

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(mascot.dataset.pose).toBe("pout");
      expect(page.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.POUT_DURATION_MS + 10);
      });
      expect(page.querySelector(".agent-mascot-bubble")).toBeNull();

      // 3. 高处大力甩出：触地后进入眩晕并弹出眩晕台词。
      act(() => {
        dispatch_primary_pointer(mascot, "pointerdown", { clientX: 200, clientY: 420 });
        vi.advanceTimersByTime(16);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 220, clientY: 200 });
        vi.advanceTimersByTime(20);
        dispatch_primary_pointer(mascot, "pointermove", { clientX: 260, clientY: 160 });
        dispatch_primary_pointer(mascot, "pointerup", { clientX: 260, clientY: 160 });
      });
      act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(mascot.dataset.pose).toBe("dizzy");
      expect(page.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();
    } finally {
      act(() => page_root.unmount());
    }
  });

  it("空闲自主散步后留在新位置且不回原位，中途摸头原地停下也不改写本机停靠偏好", () => {
    vi.useFakeTimers();
    const random_spy = vi.spyOn(Math, "random").mockReturnValue(0.2);
    const restore_rect = stub_mascot_rail_rect();

    try {
      window.localStorage.setItem("lg-agent-mascot-x-ratio", "0.1");
      render_mascot();
      const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      const initial_left = Number.parseInt(mascot.style.left, 10);

      // 空闲超过起点后进入短步随机散步，并在若干拍后明显离开原位。
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.IDLE_ROUTINE_START_MS + 1_000);
      });
      expect(mascot.dataset.pose).toBe("idle");
      expect(mascot.dataset.stance).toBe("walk");
      const moved_left = Number.parseInt(mascot.style.left, 10);
      expect(moved_left).not.toBe(initial_left);

      // 散步中途单点摸头：原地切换为开心态，不瞬移回原位，也不覆盖 localStorage。
      act(() => {
        dispatch_primary_pointer(mascot, "pointerdown");
        dispatch_primary_pointer(mascot, "pointerup");
      });
      expect(mascot.dataset.pose).toBe("happy");
      expect(mascot.dataset.stance).toBe("stand");
      expect(Number.parseInt(mascot.style.left, 10)).toBe(moved_left);
      expect(window.localStorage.getItem("lg-agent-mascot-x-ratio")).toBe("0.1");
    } finally {
      restore_rect();
      random_spy.mockRestore();
    }
  });

  it("任务执行期窗口失焦仍正常继续动画、短步自主活动并偶尔冒泡，页面隐藏后才停表", () => {
    vi.useFakeTimers();
    const random_spy = vi.spyOn(Math, "random").mockReturnValue(0.2);
    const restore_rect = stub_mascot_rail_rect();
    const hidden_descriptor = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      render_mascot({ agent_running: true, chat_running: true });
      const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      const initial_left = Number.parseInt(mascot.style.left, 10);

      // 窗口失焦但仍可见（分屏看任务跑）：不冻死，先原位稳住再短步踱步。
      act(() => {
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(MASCOT_ROUTINE_PROFILES.working.first_rest_min_ms + 900);
      });
      expect(mascot.dataset.pose).toBe("working");
      expect(mascot.dataset.stance).toBe("walk");
      expect(Number.parseInt(mascot.style.left, 10)).not.toBe(initial_left);
      expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

      // 长任务推进到首次反馈窗口后冒出一句工作台词，并在 3.5 秒后自动收起。
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.WORK_SPEECH_FIRST_MIN_MS);
      });
      expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.WORK_SPEECH_DURATION_MS + 200);
      });
      expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

      // 页面真正隐藏后才停表并复位自主节律。
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const paused_left = Number.parseInt(mascot.style.left, 10);
      expect(mascot.dataset.stance).toBe("stand");
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(Number.parseInt(mascot.style.left, 10)).toBe(paused_left);
    } finally {
      if (hidden_descriptor) {
        Object.defineProperty(document, "hidden", hidden_descriptor);
      } else {
        Reflect.deleteProperty(document, "hidden");
      }
      restore_rect();
      random_spy.mockRestore();
    }
  });
});
