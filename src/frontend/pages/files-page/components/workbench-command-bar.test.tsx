vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ owner: null }),
}));
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { batch_task_metrics, empty_batch_task_list_snapshot } from "@shared/batch-task";
import { create_batch_task_snapshot, empty_batch_task_progress } from "@domain/batch-task";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { WorkbenchCommandBar } from "./workbench-command-bar";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

function make_props(): ComponentProps<typeof WorkbenchCommandBar> {
  return {
    can_start_translation: true,
    on_request_start_translation: vi.fn(),
    batch_task: {
      metrics: batch_task_metrics(empty_batch_task_list_snapshot(), 0),
      summary: {
        status_text: "无任务",
        speed_text: null,
        tone: "neutral",
        detail_tooltip_text: "查看详情",
      },
      translation_active: false,
      task_waveform_history: [],
      task_detail_sheet_open: false,
      task_confirm_state: null,
      translation_action_blocked: false,
      open_task_detail_sheet: () => {},
      close_task_detail_sheet: () => {},
      request_start_translation: vi.fn(async () => {}),
      request_task_action_confirmation: vi.fn(),
      confirm_task_action: async () => {},
      close_task_action_confirmation: () => {},
    },
    translation_stats: null,
    can_edit_files: true,
    can_delete_selected_files: true,
    can_export_translation: true,
    on_add_file: vi.fn(),
    on_delete_selected: vi.fn(),
    on_export_translation: () => {},
  };
}

describe("WorkbenchCommandBar", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render_bar(
    props = make_props(),
  ): Promise<ComponentProps<typeof WorkbenchCommandBar>> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        <TooltipProvider>
          <WorkbenchCommandBar {...props} />
        </TooltipProvider>,
      );
    });
    return props;
  }

  function find_button(label: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) =>
      el.textContent?.includes(label),
    );
    if (!button) throw new Error(`找不到按钮：${label}`);
    return button;
  }

  it("禁用权限拦截按钮点击与快捷键，重置入口受阻塞保护并保留悬停提示", async () => {
    const props = make_props();
    props.can_delete_selected_files = false;
    props.can_edit_files = false;
    props.batch_task.translation_action_blocked = true;
    await render_bar(props);

    expect(find_button("app.action.delete").disabled).toBe(true);
    await act(async () => {
      find_button("app.action.delete").click();
      find_button("workbench_page.action.add_file").click();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true }));
    });
    expect(props.on_add_file).not.toHaveBeenCalled();
    expect(props.on_delete_selected).not.toHaveBeenCalled();

    const reset = find_button("app.action.reset");
    expect(reset.disabled).toBe(true);
    await act(async () => {
      reset.parentElement!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"][data-open]')).not.toBeNull();
  });

  it("重置请求触发会话确认，运行态摘要展示批量任务完成率", async () => {
    const props = make_props();
    const snapshot = {
      ...create_batch_task_snapshot("fixture", "request", "agent"),
      status: "running" as const,
      progress: { ...empty_batch_task_progress("request", 10), succeeded: 3 },
    };
    props.batch_task.metrics = batch_task_metrics(
      { ...empty_batch_task_list_snapshot(), tasks: [snapshot] },
      0,
    );
    props.batch_task.summary = {
      status_text: "请求运行摘要",
      speed_text: "18.00 T/s",
      tone: "success",
      detail_tooltip_text: "查看详情",
    };
    await render_bar(props);

    await act(async () => find_button("app.action.reset").click());
    expect(props.batch_task.request_task_action_confirmation).toHaveBeenCalledExactlyOnceWith(
      "reset-all",
    );
    expect(find_button("请求运行摘要")).toBeDefined();
    expect(container?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
      "30",
    );
  });
});
