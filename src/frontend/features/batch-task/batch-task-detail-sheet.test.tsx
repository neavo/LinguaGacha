import type { BatchTaskEndpoint } from "@domain/batch-task";
import { batch_task_metrics, empty_batch_task_list_snapshot } from "@shared/batch-task";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LocaleContext } from "@frontend/app/locale/locale-context";
import { create_text_resolver } from "@shared/i18n";
import { BatchTaskDetailSheet } from "./batch-task-detail-sheet";

it("空闲时保留同一侧栏轮廓，运行时显示平均速度并可请求停止", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const stop = vi.fn();
  const t = create_text_resolver("zh-CN");
  const metrics = batch_task_metrics(empty_batch_task_list_snapshot(), 0);
  const primary = {
    id: "provider",
    provider_name: "共用接入点",
    model_id: "model",
    thinking_level: "LOW",
  } as const;
  const secondary = { ...primary, thinking_level: "CUSTOM" } as const;
  const primary_info = "共用接入点 · model · 低";
  const secondary_info = "共用接入点 · model · 自定义";
  const render = (
    endpoints: readonly BatchTaskEndpoint[],
    active = endpoints.length > 0,
    open = true,
  ) =>
    act(async () =>
      root.render(
        <LocaleContext.Provider value={{ locale: "zh-CN", t }}>
          <BatchTaskDetailSheet
            open={open}
            summary={{
              status_text: active ? "正在处理批量任务" : "无任务",
              tone: active ? "success" : "neutral",
            }}
            metrics={{
              ...metrics,
              kind: active ? "mixed" : null,
              endpoints,
              request_in_flight_count: active ? 4 : 0,
              average_speed: active ? 24 : 0,
            }}
            waveform_history={active ? [77] : []}
            on_close={() => {}}
            on_request_stop_confirmation={stop}
          />
        </LocaleContext.Provider>,
      ),
    );
  vi.useFakeTimers();
  try {
    await render([], false, false);
    await render([]);
    await act(async () => vi.runOnlyPendingTimersAsync());
    const sheet = document.querySelector('[role="dialog"]')!;
    const stop_button = [...sheet.querySelectorAll("button")].find(
      (button) => button.textContent === "停止",
    )!;
    const close_button = sheet.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')!;
    expect(document.activeElement).toBe(close_button);
    const statistics = () =>
      Object.fromEntries(
        [...sheet.querySelectorAll("dt")].map((term) => [
          term.textContent,
          [...(term.nextElementSibling?.children ?? [])].map((item) => item.textContent).join(" "),
        ]),
      );
    expect(statistics()).toMatchObject({
      剩余时间: "00:00:00",
      平均速度: "0.00 T/s",
      "输入 Token": "0 T",
      实时任务数: "0 Task",
    });
    expect(sheet.querySelector("canvas")).not.toBeNull();
    expect(stop_button.disabled).toBe(true);

    await render([primary]);
    const current_endpoint = () => sheet.querySelector("[title]")?.textContent;
    expect(current_endpoint()).toBe(primary_info);
    await render([primary, secondary]);
    expect(statistics()).toMatchObject({
      平均速度: "24.00 T/s",
      实时任务数: "4 Task",
    });
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(current_endpoint()).toBe(secondary_info);
    const endpoint_slot = sheet.querySelector<HTMLElement>("[title]")?.parentElement;
    await act(async () => endpoint_slot?.focus());
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(current_endpoint()).toBe(secondary_info);
    await act(async () => endpoint_slot?.blur());
    await act(async () => vi.runOnlyPendingTimersAsync());
    expect(current_endpoint()).toBe(primary_info);
    await render([secondary]);
    expect(current_endpoint()).toBe(secondary_info);
    await render([{ ...primary, provider_name: "" }]);
    expect(current_endpoint()).toBe("model · 低");
    expect(sheet.querySelector("[title]")?.getAttribute("title")).toBe("model · 低");
    await act(async () => stop_button.click());
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});
