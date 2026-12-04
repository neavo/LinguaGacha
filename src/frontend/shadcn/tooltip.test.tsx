import { act, createRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, TooltipTarget } from "./tooltip";

describe("Tooltip", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => vi.useFakeTimers());

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.useRealTimers();
  });

  /** 挂载普通按钮或禁用控件包装，覆盖触发器的事件和 ref 转交。 */
  async function render(
    actions_ref?: RefObject<{ close: () => void; unmount: () => void } | null>,
  ): Promise<HTMLElement> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <TooltipProvider delay={0}>
          <Tooltip actionsRef={actions_ref}>
            {actions_ref ? (
              <TooltipTrigger
                render={
                  <TooltipTarget>
                    <button disabled>提示按钮</button>
                  </TooltipTarget>
                }
              />
            ) : (
              <TooltipTrigger>提示按钮</TooltipTrigger>
            )}
            <TooltipContent>提示内容</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      ),
    );
    const trigger = container.querySelector<HTMLElement>("[data-tooltip-trigger]");
    if (trigger === null) throw new Error("缺少 Tooltip 触发器");
    return trigger;
  }

  /** 按指针移动和鼠标悬停顺序模拟窗口恢复后的交互。 */
  async function move_pointer(
    target: HTMLElement,
    x: number,
    y: number,
    enter = false,
  ): Promise<void> {
    await act(async () =>
      target.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: y }),
      ),
    );
    await act(async () => {
      if (enter)
        target.dispatchEvent(
          new MouseEvent("mouseenter", { bubbles: true, clientX: x, clientY: y }),
        );
      target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
      vi.runAllTimers();
    });
  }

  it.each([false, true])("窗口恢复后由真实移动恢复提示，外部 actionsRef=%s", async (external) => {
    const trigger = await render(external ? createRef() : undefined);

    await move_pointer(trigger, 10, 10, true);
    expect(document.querySelector('[role="tooltip"][data-open]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="tooltip"][data-open]')).toBeNull();

    await act(async () => window.dispatchEvent(new Event("focus")));
    const restored_trigger = container?.querySelector<HTMLElement>("[data-tooltip-trigger]");
    if (restored_trigger === undefined || restored_trigger === null) {
      throw new Error("缺少恢复后的 Tooltip 触发器");
    }
    expect(restored_trigger).toBe(trigger);
    await move_pointer(restored_trigger, 10, 10);
    expect(document.querySelector('[role="tooltip"][data-open]')).toBeNull();

    await move_pointer(restored_trigger, 20, 10);
    expect(document.querySelector('[role="tooltip"][data-open]')).not.toBeNull();
  });

  it("render 组合保留宿主 data-slot 且附加触发器标记", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <TooltipProvider delay={0}>
          <Tooltip>
            <TooltipTrigger render={<div data-slot="custom-slot">宿主</div>} />
            <TooltipContent>提示内容</TooltipContent>
          </Tooltip>
        </TooltipProvider>,
      ),
    );
    const host = container.querySelector<HTMLElement>('[data-slot="custom-slot"]');
    expect(host).not.toBeNull();
    expect(host?.hasAttribute("data-tooltip-trigger")).toBe(true);
  });
});
