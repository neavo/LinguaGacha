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

const APPEARANCE: AppearanceContextValue = {
  theme_preference: "light",
  resolved_theme: "light",
  font_preference: "lg-base",
  font_size_preference: "normal",
  set_font_size_preference: () => {},
  set_theme_preference: () => {},
  set_font_preference: () => {},
};
const BASE_PROPS: ComponentProps<typeof AgentMascot> = {
  active: true,
  agent_running: false,
  chat_running: false,
  attention: false,
  has_error: false,
  has_queue: false,
  restoring: false,
  tip_context: { search_model: false, media_model: false },
  completed_round_id: null,
  exported_round_id: null,
};

function pointer(
  target: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX = 0,
  clientY = 0,
): void {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
  Object.defineProperty(e, "isPrimary", { value: true });
  Object.defineProperty(e, "pointerId", { value: 1 });
  target.dispatchEvent(e);
}

describe("AgentMascot", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    reset_session_mascot_tips_for_tests();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    reset_session_mascot_tips_for_tests();
    window.localStorage.clear();
  });

  function render_mascot(
    overrides: Partial<ComponentProps<typeof AgentMascot>> = {},
    target_root = root,
  ): void {
    act(() =>
      target_root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext.Provider value={APPEARANCE}>
            <BatchTaskSessionContext.Provider value={{ metrics: { kind: null } } as BatchTask}>
              <AgentMascot {...BASE_PROPS} {...overrides} />
            </BatchTaskSessionContext.Provider>
          </AppearanceContext.Provider>
        </LocaleProvider>,
      ),
    );
  }

  it("摸头限时开心、连戳炸毛，轮次真正成功进入持久庆祝直到新任务打断", () => {
    vi.useFakeTimers();
    render_mascot();
    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;

    act(() => {
      pointer(mascot, "pointerdown");
      pointer(mascot, "pointerup");
    });
    expect(mascot.dataset.pose).toBe("happy");
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.HAPPY_DURATION_MS + 10);
    });
    expect(mascot.dataset.pose).toBe("idle");

    act(() => {
      for (let i = 0; i < MASCOT_TIMING.POKE_COMBO_POUT_COUNT; i++) {
        pointer(mascot, "pointerdown");
        pointer(mascot, "pointerup");
      }
    });
    expect(mascot.dataset.pose).toBe("pout");
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.POUT_DURATION_MS + 10);
    });

    // 手动停止不庆祝；真正成功则持久保持庆祝直到新任务开始
    render_mascot({ agent_running: true });
    render_mascot({ agent_running: false, completed_round_id: null });
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    render_mascot({ agent_running: true });
    render_mascot({ agent_running: false, completed_round_id: "round-1" });
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(mascot.dataset.pose).toBe("happy");
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBeTruthy();

    render_mascot({ agent_running: true, completed_round_id: "round-1" });
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();
  });

  it("未配置模型弹出一次性小 Tip，支持悬停保活、条件失效收起与点击跳转", () => {
    vi.useFakeTimers();
    const on_open_model_settings = vi.fn();
    const search_only = { search_model: true, media_model: false };
    const media_only = { search_model: false, media_model: true };

    render_mascot({ tip_context: search_only });
    render_mascot({ tip_context: search_only, agent_running: true, chat_running: true });
    const tip = container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--tip")!;
    expect(tip).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    act(() => {
      tip.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(container.querySelector(".agent-mascot-bubble--tip")).not.toBeNull();

    act(() => {
      tip.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(5_100);
    });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    // 同会话不复现已弹出的 search Tip；切换另一未配置项弹出并可点击跳转
    render_mascot({ tip_context: search_only, agent_running: false, chat_running: false });
    render_mascot({ tip_context: search_only, agent_running: true, chat_running: true });
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

    render_mascot({
      tip_context: media_only,
      agent_running: false,
      chat_running: false,
      on_open_model_settings,
    });
    render_mascot({
      tip_context: media_only,
      agent_running: true,
      chat_running: true,
      on_open_model_settings,
    });
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--tip")!.click());
    expect(on_open_model_settings).toHaveBeenCalledOnce();
    expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();
  });

  it("导出后展示点星气泡并受忙碌退让，点击跳转 GitHub 后永久隐藏", async () => {
    const open_external = vi.fn(async () => undefined);
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { openExternalUrl: open_external } }),
    );

    render_mascot({ exported_round_id: "export-1" });
    expect(container.querySelector(".agent-mascot-bubble--action")).not.toBeNull();
    render_mascot({ exported_round_id: "export-1", agent_running: true });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    render_mascot({ exported_round_id: "export-1" });

    // 取消保留，确认主动作打开仓库并永久隐藏
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click());
    act(() =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click(),
    );
    expect(container.querySelector(".agent-mascot-bubble--action")).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(open_external).toHaveBeenCalledExactlyOnceWith(GITHUB_REPOSITORY_URL);
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();

    act(() => root.render(null));
    render_mascot({ exported_round_id: "export-1" });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
  });

  it("队列抬升停靠、拖拽抛摔撞壁与眩晕、散步不改偏好，窗口失焦继续而隐藏停表", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.2);
    const orig_rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
      if (this.classList.contains("agent-mascot-rail")) return new DOMRect(0, 420, 456, 0);
      if (this.classList.contains("agent-page")) return new DOMRect(0, 0, 500, 600);
      return orig_rect.call(this);
    };

    const queue_el = document.createElement("div");
    const page = document.createElement("div");
    page.className = "agent-page";
    queue_el.getBoundingClientRect = () => new DOMRect(0, 120, 400, 48);
    page.getBoundingClientRect = () => new DOMRect(0, 180, 400, 100);
    container.append(queue_el, page);
    const queue_ref = createRef<HTMLDivElement>();
    queue_ref.current = queue_el;
    const page_root = createRoot(page);
    const hidden_desc = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      window.localStorage.setItem("lg-agent-mascot-x-ratio", "0.1");
      render_mascot({ has_queue: true, queue_ref }, page_root);
      const rail = page.querySelector<HTMLDivElement>(".agent-mascot-rail")!;
      const mascot = page.querySelector<HTMLDivElement>(".agent-mascot")!;
      expect(rail.dataset.docked).toBe("queue");
      expect(rail.style.getPropertyValue("--mascot-dock-lift")).toBe("60px");

      // 自主散步中途摸头原地停下不改写 localStorage
      render_mascot({ has_queue: false, queue_ref }, page_root);
      const start_left = Number.parseInt(mascot.style.left, 10);
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.IDLE_ROUTINE_START_MS + 1_000);
      });
      expect(mascot.dataset.stance).toBe("walk");
      expect(Number.parseInt(mascot.style.left, 10)).not.toBe(start_left);
      act(() => {
        pointer(mascot, "pointerdown");
        pointer(mascot, "pointerup");
      });
      expect(window.localStorage.getItem("lg-agent-mascot-x-ratio")).toBe("0.1");

      // 高处大力甩出落地眩晕
      act(() => {
        pointer(mascot, "pointerdown", 200, 420);
        vi.advanceTimersByTime(16);
        pointer(mascot, "pointermove", 220, 200);
        vi.advanceTimersByTime(20);
        pointer(mascot, "pointermove", 260, 160);
        pointer(mascot, "pointerup", 260, 160);
        vi.advanceTimersByTime(1_500);
      });
      expect(mascot.dataset.pose).toBe("dizzy");

      // 任务中失焦继续踱步并冒泡，页面隐藏后停表
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.DIZZY_DURATION_MS + 10);
      });
      render_mascot({ agent_running: true, chat_running: true }, page_root);
      act(() => {
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(MASCOT_ROUTINE_PROFILES.working.first_rest_min_ms + 900);
      });
      expect(mascot.dataset.stance).toBe("walk");
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(mascot.dataset.stance).toBe("stand");
    } finally {
      if (hidden_desc) Object.defineProperty(document, "hidden", hidden_desc);
      else Reflect.deleteProperty(document, "hidden");
      HTMLElement.prototype.getBoundingClientRect = orig_rect;
      act(() => page_root.unmount());
    }
  });
});
