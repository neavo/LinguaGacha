import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppearanceContext,
  type AppearanceContextValue,
} from "@frontend/app/appearance/appearance-context";
import { BatchTaskSessionContext } from "@frontend/app/session/batch-task/batch-task-session-context";
import type { BatchTask } from "@frontend/app/session/batch-task/use-batch-task";
import { AgentMascot } from "./agent-mascot";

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

/** 派发兼容 jsdom 的主键指针事件，模拟轻点摸头交互。 */
function dispatch_primary_pointer(target: HTMLElement, type: "pointerdown" | "pointerup"): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(event, "isPrimary", { value: true });
  Object.defineProperty(event, "pointerId", { value: 1 });
  target.dispatchEvent(event);
}

describe("AgentMascot", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    window.localStorage.clear();
  });

  it("单点摸头切换为 happy，短时间内连戳 3 次切换为 pout", () => {
    act(() => {
      root.render(
        <AppearanceContext.Provider value={APPEARANCE_FIXTURE}>
          <BatchTaskSessionContext.Provider value={IDLE_BATCH_FIXTURE}>
            <AgentMascot
              active
              agent_running={false}
              attention={false}
              has_error={false}
              has_queue={false}
              celebration_key={null}
            />
          </BatchTaskSessionContext.Provider>
        </AppearanceContext.Provider>,
      );
    });

    const mascot = container.querySelector<HTMLDivElement>(".agent-mascot")!;
    expect(mascot.dataset.pose).toBe("idle");

    act(() => {
      dispatch_primary_pointer(mascot, "pointerdown");
      dispatch_primary_pointer(mascot, "pointerup");
    });
    expect(mascot.dataset.pose).toBe("happy");

    act(() => {
      dispatch_primary_pointer(mascot, "pointerdown");
      dispatch_primary_pointer(mascot, "pointerup");
      dispatch_primary_pointer(mascot, "pointerdown");
      dispatch_primary_pointer(mascot, "pointerup");
    });
    expect(mascot.dataset.pose).toBe("pout");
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

    const render_mascot = (has_queue: boolean): void => {
      act(() => {
        op_root.render(
          <AppearanceContext.Provider value={APPEARANCE_FIXTURE}>
            <BatchTaskSessionContext.Provider value={IDLE_BATCH_FIXTURE}>
              <AgentMascot
                active
                agent_running={false}
                attention={false}
                has_error={false}
                has_queue={has_queue}
                queue_ref={queue_ref}
                celebration_key={null}
              />
            </BatchTaskSessionContext.Provider>
          </AppearanceContext.Provider>,
        );
      });
    };

    try {
      render_mascot(true);
      const rail = op_el.querySelector<HTMLDivElement>(".agent-mascot-rail")!;
      expect(rail.dataset.docked).toBe("queue");
      expect(rail.style.getPropertyValue("--mascot-dock-lift")).toBe("60px");

      render_mascot(false);
      expect(rail.dataset.docked).toBeUndefined();
      expect(rail.style.getPropertyValue("--mascot-dock-lift")).toBe("");
    } finally {
      act(() => op_root.unmount());
    }
  });
});
