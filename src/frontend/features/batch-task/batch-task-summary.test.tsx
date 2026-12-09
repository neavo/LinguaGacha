import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BatchTaskSummary } from "./batch-task-summary";
import type { BatchTaskSummaryDisplay } from "./batch-task-display";
import { TooltipProvider } from "@frontend/widgets/tooltip";

const running_display: BatchTaskSummaryDisplay = {
  status_text: "翻译中",
  speed_text: "2.47 KT/S",
  tone: "success",
  detail_tooltip_text: "点击查看详情",
};

describe("BatchTaskSummary", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  async function render_summary(
    props: {
      open_tooltip_on_start?: boolean;
      active?: boolean;
      stopping?: boolean;
      completion_percent?: number | null;
      on_open?: () => void;
    } = {},
  ) {
    const active = Boolean(props.active || props.stopping);
    if (container === null) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <BatchTaskSummary
            variant="capsule"
            class_name="summary-layout"
            open_tooltip_on_start={props.open_tooltip_on_start ?? false}
            display={{
              ...running_display,
              speed_text: active ? running_display.speed_text : null,
              status_text: props.stopping ? "停止中" : active ? "翻译中" : "无任务",
              tone: props.stopping ? "warning" : active ? "success" : "neutral",
            }}
            completion_percent={props.completion_percent ?? null}
            on_open={props.on_open ?? vi.fn()}
          />
        </TooltipProvider>,
      ),
    );
  }

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  it("开启主动提示时任务启动弹出详情提示，点击后收起并打开详情", async () => {
    const on_open = vi.fn();
    await render_summary({ on_open, open_tooltip_on_start: true });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    await render_summary({
      active: true,
      on_open,
      open_tooltip_on_start: true,
      completion_percent: 40,
    });
    expect(document.body.querySelector('[role="tooltip"]')).not.toBeNull();
    const trigger = container!.querySelector("button")!;
    expect(container!.querySelector(".summary-layout")).toBe(trigger);
    expect(container!.querySelector('[role="progressbar"]')?.closest("button")).toBeNull();

    await act(async () => trigger.click());
    expect(on_open).toHaveBeenCalledOnce();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("未开启主动提示不弹窗，停止中更新进度且结束后收起进度条", async () => {
    await render_summary({ active: true, completion_percent: 40 });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    await render_summary({ active: true, stopping: true, completion_percent: 60 });
    const progress = container!.querySelector('[role="progressbar"]')!;
    expect(progress.getAttribute("aria-valuenow")).toBe("60");
    expect(progress.getAttribute("aria-label")).toBe("停止中");

    await render_summary({ completion_percent: 60 });
    expect(container!.querySelector('[role="progressbar"]')).toBeNull();
    expect(container!.querySelector("button")?.textContent).not.toContain(
      running_display.speed_text,
    );
  });
});
