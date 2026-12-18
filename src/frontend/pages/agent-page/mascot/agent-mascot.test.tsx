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
  MASCOT_ROUTINE,
  MASCOT_TIMING,
  read_mascot_session_runtime,
  reset_mascot_session_for_tests,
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
  restoring: false,
  tip_context: { search_model: false, media_model: false },
  completed_round: null,
};

/** 派发带主指针属性的基础指针事件，供触摸/鼠标交互测试复用。 */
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
    reset_mascot_session_for_tests();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    reset_mascot_session_for_tests();
    window.localStorage.clear();
  });

  /** 在测试所需的最小 Provider 树内挂载或更新桌宠组件。 */
  function render_mascot(
    overrides: Partial<ComponentProps<typeof AgentMascot>> = {},
    target_root = root,
    batch_kind: string | null = null,
  ): void {
    act(() =>
      target_root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext.Provider value={APPEARANCE}>
            <BatchTaskSessionContext.Provider
              value={{ metrics: { kind: batch_kind } } as BatchTask}
            >
              <AgentMascot {...BASE_PROPS} {...overrides} />
            </BatchTaskSessionContext.Provider>
          </AppearanceContext.Provider>
        </LocaleProvider>,
      ),
    );
  }

  it("坐下时画面和气泡一起下移、任务与待决策切换保持坐姿不弹起，摸头后恢复站姿锚点", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const search_tip = { search_model: true, media_model: false };
    render_mascot({ tip_context: search_tip });
    render_mascot({ tip_context: search_tip, agent_running: true, chat_running: true });
    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    const canvas = mascot.querySelector("canvas")!;
    const anchor = container.querySelector<HTMLDivElement>(".agent-mascot-bubble-anchor")!;
    const initial_transform = mascot.style.transform;
    act(() => {
      vi.advanceTimersByTime(MASCOT_ROUTINE.INITIAL_STAND_MS);
    });
    expect(mascot.dataset.stance).toBe("sit");
    expect(mascot.style.transform).toBe(initial_transform);
    const offset = Number.parseFloat(canvas.style.translate.split(" ")[1]!);
    expect(offset).toBeGreaterThan(0);
    expect(Number.parseFloat(anchor.style.getPropertyValue("--mascot-anchor-y"))).toBe(-offset);

    // 切入待决策态及退回空闲，均不打断坐姿。
    render_mascot({ tip_context: search_tip, attention: true });
    expect(mascot.dataset.pose).toBe("attention");
    expect(mascot.dataset.stance).toBe("sit");
    render_mascot({ tip_context: search_tip });
    expect(mascot.dataset.stance).toBe("sit");

    act(() => {
      pointer(mascot, "pointerdown");
      pointer(mascot, "pointerup");
    });
    expect(mascot.dataset.stance).toBe("stand");
    expect(canvas.style.translate).toBeFalsy();
    expect(
      container
        .querySelector<HTMLDivElement>(".agent-mascot-bubble-anchor")!
        .style.getPropertyValue("--mascot-anchor-y"),
    ).toBe("0px");
  });

  it("摸头限时开心、连戳炸毛，任务成功进入持久庆祝直到新任务或交互清除", () => {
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

    // 手动停止不庆祝；摸头期间完成任务先保留当前开心表情，结束后再切入持久庆祝
    render_mascot({ agent_running: true });
    render_mascot({ agent_running: false, completed_round: null });
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    render_mascot({ agent_running: true });
    act(() => {
      pointer(mascot, "pointerdown");
      pointer(mascot, "pointerup");
    });
    const line = container.querySelector(".agent-mascot-bubble__line")!;
    const happy = line.textContent;
    render_mascot({
      agent_running: false,
      completed_round: { roundId: "round-1", exported: false },
    });
    expect(mascot.dataset.pose).toBe("happy");
    expect(container.querySelector(".agent-mascot-bubble__line")?.textContent).toBe(happy);
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.IDLE_TO_SLEEP_MS);
    });
    expect(mascot.dataset.pose).toBe("celebrate");
    const celebration = container.querySelector(".agent-mascot-bubble__line")!.textContent;
    expect(celebration).not.toBe(happy);

    render_mascot({ agent_running: true, completed_round: null });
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

  it("跨工程恢复原庆祝台词和点星，拖拽与摸头只清除所在工程的庆祝", () => {
    vi.useFakeTimers();
    const export_a = { roundId: "export-a", exported: true } as const;
    render_mascot({ completed_round: export_a });
    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    expect(mascot.dataset.pose).toBe("celebrate");
    const line_a = container.querySelector(
      ".agent-mascot-bubble--action .agent-mascot-bubble__line",
    )!.textContent;

    // 从长时间庆祝直接切到空闲工程，入睡计时应从切换时开始。
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.IDLE_TO_SLEEP_MS + 1_000);
    });
    expect(mascot.dataset.pose).toBe("celebrate");
    act(() => root.render(null));
    render_mascot();
    const mascot_b = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    expect(mascot_b.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();

    render_mascot({ completed_round: { roundId: "export-b", exported: true } });
    expect(mascot_b.dataset.pose).toBe("celebrate");
    act(() => {
      pointer(mascot_b, "pointerdown", 100, 400);
      pointer(mascot_b, "pointermove", 120, 380);
      pointer(mascot_b, "pointerup", 120, 380);
    });
    expect(mascot_b.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();

    act(() => root.render(null));
    // 批量任务暂时遮住庆祝，回到空闲时仍显示工程 A 的原台词。
    render_mascot({ completed_round: export_a }, root, "translate");
    const mascot_a_again = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    expect(mascot_a_again.dataset.pose).toBe("working");
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    render_mascot({ completed_round: export_a });
    expect(mascot_a_again.dataset.pose).toBe("celebrate");
    expect(
      container.querySelector(".agent-mascot-bubble--action .agent-mascot-bubble__line")
        ?.textContent,
    ).toBe(line_a);

    act(() => {
      pointer(mascot_a_again, "pointerdown");
      pointer(mascot_a_again, "pointerup");
    });
    expect(mascot_a_again.dataset.pose).toBe("happy");
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.HAPPY_DURATION_MS + 10);
    });
    expect(mascot_a_again.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble")).toBeNull();
    act(() => root.render(null));
    render_mascot({ completed_round: export_a });
    expect(container.querySelector<HTMLDivElement>(".agent-mascot")!.dataset.pose).toBe("idle");
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
  });

  it("取消点星保留庆祝，确认后打开仓库，后续导出只显示庆祝台词", async () => {
    vi.useFakeTimers();
    const open_external = vi.fn(async () => undefined);
    vi.stubGlobal(
      "desktopApp",
      create_desktop_bridge_api_mock({ methods: { openExternalUrl: open_external } }),
    );

    render_mascot({ completed_round: { roundId: "export", exported: true } });
    const star_mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click());
    act(() =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click(),
    );
    expect(container.querySelector(".agent-mascot-bubble--action")).not.toBeNull();
    expect(star_mascot.dataset.pose).toBe("celebrate");

    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.IDLE_TO_SLEEP_MS + 1_000);
    });
    act(() => container.querySelector<HTMLButtonElement>(".agent-mascot-bubble--action")!.click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(open_external).toHaveBeenCalledExactlyOnceWith(GITHUB_REPOSITORY_URL);
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    expect(star_mascot.dataset.pose).toBe("idle");

    act(() => root.render(null));
    render_mascot({ completed_round: { roundId: "export-c", exported: true } });
    expect(container.querySelector(".agent-mascot-bubble--action")).toBeNull();
    expect(container.querySelector<HTMLDivElement>(".agent-mascot")!.dataset.pose).toBe(
      "celebrate",
    );
  });

  it("批量任务断连时暂停道具动作，重连后从原拍继续", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    render_mascot({}, root, "translate");
    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    const runtime = () => read_mascot_session_runtime(() => 0).interaction.action;
    act(() => {
      vi.advanceTimersByTime((runtime().target_ticks + 1) * MASCOT_TIMING.TICK_MS);
    });
    const active_prop = runtime();
    expect(active_prop.kind).not.toBe("idle");

    render_mascot({ has_error: true }, root, "translate");
    act(() => {
      vi.advanceTimersByTime(MASCOT_TIMING.ERROR_DURATION_MS + MASCOT_TIMING.TICK_MS);
    });
    expect(mascot.dataset.pose).toBe("error");
    expect(mascot.dataset.action).toBe("error");

    render_mascot({}, root, "translate");
    expect(mascot.dataset.pose).toBe("working");
    expect(mascot.dataset.action).toBe(active_prop.kind);
    expect(runtime().phase_ticks).toBe(active_prop.phase_ticks);
  });

  it("多工程卸载重挂同步漫步与悬空位置、情绪、小 Tip 剩余时长与日常动作，且切空闲不打断动作或误触庆祝", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.2);
    const orig_rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
      if (this.classList.contains("agent-mascot-rail")) return new DOMRect(12, 420, 456, 0);
      if (this.classList.contains("agent-page")) return new DOMRect(0, 0, 500, 600);
      return orig_rect.call(this);
    };

    try {
      const search_tip = { search_model: true, media_model: false };
      render_mascot({ tip_context: search_tip });
      const first_mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      const initial_left = Number.parseInt(first_mascot.style.left, 10);

      // 自主漫步一段距离（不写 localStorage），随后触发小 Tip 并进入工作态
      act(() => {
        vi.advanceTimersByTime(MASCOT_ROUTINE.INITIAL_STAND_MS + 1_500);
      });
      const strolled_left = Number.parseInt(first_mascot.style.left, 10);
      expect(strolled_left).not.toBe(initial_left);
      expect(window.localStorage.getItem("lg-agent-mascot-x-ratio")).toBeNull();

      render_mascot({ tip_context: search_tip, agent_running: true, chat_running: true });
      expect(first_mascot.dataset.stance).toBe("walk");
      expect(container.querySelector(".agent-mascot-bubble--tip")).not.toBeNull();

      // 摸头后恢复工作姿态，保留散步到达的位置。
      act(() => {
        pointer(first_mascot, "pointerdown");
        pointer(first_mascot, "pointerup");
      });
      expect(first_mascot.dataset.pose).toBe("happy");
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      expect(first_mascot.dataset.pose).toBe("working");
      const before_switch_left = Number.parseInt(first_mascot.style.left, 10);
      expect(before_switch_left).not.toBe(initial_left);
      const resumed_action = first_mascot.dataset.action;

      // 模拟切换到另一正在运行批量任务的工程：卸载重挂后位置、动作与 Tip 剩余倒计时无缝同步
      act(() => root.render(null));
      render_mascot({ tip_context: search_tip, agent_running: false }, root, "translate");
      const second_mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      expect(Number.parseInt(second_mascot.style.left, 10)).toBe(before_switch_left);
      expect(second_mascot.dataset.pose).toBe("working");
      expect(second_mascot.dataset.action).toBe(resumed_action);
      expect(container.querySelector(".agent-mascot-bubble--tip")).not.toBeNull();

      // 剩余约 6s 后小 Tip 按续接倒计时自动收起
      act(() => {
        vi.advanceTimersByTime(6_100);
      });
      expect(container.querySelector(".agent-mascot-bubble--tip")).toBeNull();

      // 长任务后切到空闲工程，既不立即入睡，也不误触庆祝。
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.IDLE_TO_SLEEP_MS);
      });
      const latest_left = second_mascot.style.left;
      const latest_action = read_mascot_session_runtime(() => 0).interaction.action;
      act(() => root.render(null));
      render_mascot();
      const idle_mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      expect(idle_mascot.style.left).toBe(latest_left);
      expect(idle_mascot.dataset.pose).toBe("idle");
      expect(read_mascot_session_runtime(() => 0).interaction.action).toEqual(latest_action);

      // 拖拽悬空中途切工程时，卸载兜底把最新横坐标落回会话态，不闪回起飞前位置
      act(() => {
        pointer(idle_mascot, "pointerdown", 100, 400);
        pointer(idle_mascot, "pointermove", 220, 320);
      });
      const dragged_left = Number.parseInt(idle_mascot.style.left, 10);
      expect(dragged_left).not.toBe(latest_left);
      act(() => root.render(null));
      render_mascot();
      const resumed_mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
      expect(Number.parseInt(resumed_mascot.style.left, 10)).toBe(dragged_left);

      // 摸头开心后立即切工程：情绪同步带入新工程
      act(() => {
        pointer(resumed_mascot, "pointerdown");
        pointer(resumed_mascot, "pointerup");
      });
      expect(resumed_mascot.dataset.pose).toBe("happy");
      act(() => root.render(null));
      render_mascot();
      expect(container.querySelector<HTMLDivElement>(".agent-mascot")!.dataset.pose).toBe("happy");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = orig_rect;
    }
  });

  it("状态区两级台阶站位与气泡抬升、漫步遇台阶自动跳阶保姿态、台阶消失自然落回、拖拽抛摔与显隐停表", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.2);
    const orig_rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
      if (this.classList.contains("agent-mascot-rail")) return new DOMRect(12, 420, 456, 0);
      if (this.classList.contains("agent-page")) return new DOMRect(0, 0, 500, 600);
      if (this.classList.contains("agent-page__status-zone")) return new DOMRect(0, 348, 500, 64);
      if (this.classList.contains("agent-input-queue")) return new DOMRect(44, 384, 420, 28);
      if (this.classList.contains("agent-doing")) return new DOMRect(96, 348, 256, 28);
      return orig_rect.call(this);
    };

    const status_zone = document.createElement("div");
    status_zone.className = "agent-page__status-zone";
    const doing_el = document.createElement("div");
    doing_el.className = "agent-doing";
    const queue_el = document.createElement("div");
    queue_el.className = "agent-input-queue";
    status_zone.append(doing_el, queue_el);

    const page = document.createElement("div");
    page.className = "agent-page";
    container.append(status_zone, page);
    const status_zone_ref = createRef<HTMLDivElement>();
    status_zone_ref.current = status_zone;
    const page_root = createRoot(page);
    const hidden_desc = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

    try {
      // 停靠在状态条正上方（x_ratio=0.5 -> left=200, foot_x=228 落在状态条 [84, 340]）：直接站到二级台阶 -72px，气泡同步抬升。
      window.localStorage.setItem("lg-agent-mascot-x-ratio", "0.5");
      render_mascot(
        { status_zone_ref, completed_round: { roundId: "export-1", exported: true } },
        page_root,
      );
      const mascot = page.querySelector<HTMLDivElement>(".agent-mascot")!;
      const bubble_anchor = page.querySelector<HTMLDivElement>(".agent-mascot-bubble-anchor")!;
      expect(mascot.style.transform).toContain("-72px");
      expect(bubble_anchor.style.getPropertyValue("--mascot-anchor-y")).toBe("72px");

      // 移除状态条后保留队列：脚下高度由 -72px 降为 -36px，触发自主下落（不切 dragging、气泡保持可见）并最终稳稳落到队列顶边。
      await act(async () => {
        doing_el.remove();
      });
      act(() => {
        vi.advanceTimersByTime(32);
      });
      expect(mascot.dataset.pose).not.toBe("dragging");
      expect(page.querySelector(".agent-mascot-bubble")).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(mascot.style.transform).toContain("-36px");

      // 队列也移除后自然落回输入框地面 0px；开启新会话从左侧空地挂载，验证漫步遇前方状态条自动跳阶。
      await act(async () => {
        queue_el.remove();
      });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(mascot.style.transform).toBe("");

      reset_mascot_session_for_tests();
      // 保存位置落在状态条左侧过渡带，挂载时先退到最近的安全边缘。
      window.localStorage.setItem("lg-agent-mascot-x-ratio", "0.1");
      act(() => page_root.render(null));
      status_zone.append(doing_el);
      render_mascot({ status_zone_ref }, page_root);
      const hop_mascot = page.querySelector<HTMLDivElement>(".agent-mascot")!;
      expect(hop_mascot.style.transform).toBe("");

      expect(hop_mascot.style.left).toBe("28px");

      // 从边缘起跳，越过过渡带后站上状态条。
      let saw_jump = false;
      act(() => {
        vi.advanceTimersByTime(MASCOT_ROUTINE.INITIAL_STAND_MS);
      });
      for (let i = 0; i < 60; i++) {
        act(() => {
          vi.advanceTimersByTime(50);
        });
        if (hop_mascot.dataset.stance === "jump") {
          saw_jump = true;
          expect(hop_mascot.dataset.pose).toBe("idle");
        }
        if (hop_mascot.style.transform.includes("-72px")) break;
      }
      expect(saw_jump).toBe(true);
      expect(Number.parseFloat(hop_mascot.style.left)).toBeGreaterThanOrEqual(56);
      expect(hop_mascot.style.transform).toContain("-72px");

      // 摸头停下且不改写 localStorage。
      act(() => {
        pointer(hop_mascot, "pointerdown");
        pointer(hop_mascot, "pointerup");
      });
      expect(window.localStorage.getItem("lg-agent-mascot-x-ratio")).toBe("0.1");

      // 高处大力甩出落地眩晕。
      act(() => {
        pointer(hop_mascot, "pointerdown", 200, 348);
        vi.advanceTimersByTime(16);
        pointer(hop_mascot, "pointermove", 220, 160);
        vi.advanceTimersByTime(20);
        pointer(hop_mascot, "pointermove", 260, 120);
        pointer(hop_mascot, "pointerup", 260, 120);
        vi.advanceTimersByTime(1_500);
      });
      expect(hop_mascot.dataset.pose).toBe("dizzy");

      // 失焦继续走，隐藏停表，恢复时立即显示续走后的位置。
      act(() => {
        vi.advanceTimersByTime(MASCOT_TIMING.DIZZY_DURATION_MS + 10);
      });
      render_mascot({ status_zone_ref, agent_running: true, chat_running: true }, page_root);
      act(() => {
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(MASCOT_ROUTINE.STAND_MIN_MS + 2_000);
      });
      expect(["walk", "jump"]).toContain(hop_mascot.dataset.stance);
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const frozen_tick = read_mascot_session_runtime(() => 0).tick;
      const frozen_left = hop_mascot.style.left;
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(read_mascot_session_runtime(() => 0).tick).toBe(frozen_tick);
      act(() => {
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(hop_mascot.style.left).not.toBe(frozen_left);
    } finally {
      if (hidden_desc) Object.defineProperty(document, "hidden", hidden_desc);
      else Reflect.deleteProperty(document, "hidden");
      HTMLElement.prototype.getBoundingClientRect = orig_rect;
      act(() => page_root.unmount());
    }
  });
});
