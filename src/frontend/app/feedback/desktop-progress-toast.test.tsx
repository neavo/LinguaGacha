import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopProgressToast } from "./desktop-progress-toast";
import { dismiss_toast, push_progress_toast } from "./desktop-toast";

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  dismiss_toast();
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
});

it("进度胶囊与遮罩消费同一快照，展示重挂载后仍可结束原任务", async () => {
  const container = document.createElement("div");
  let root = createRoot(container);
  const id = push_progress_toast({ message: "处理中", presentation: "modal" });
  try {
    await act(async () => root.render(<DesktopProgressToast />));
    expect(
      container.querySelector(".cn-progress-toast-modal-layer")?.getAttribute("data-visible"),
    ).toBe("false");
    expect(container.querySelector(".cn-progress-toast")).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(
      container.querySelector(".cn-progress-toast-modal-layer")?.getAttribute("data-visible"),
    ).toBe("true");
    expect(container.querySelector(".cn-progress-toast")?.textContent).toContain("处理中");

    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<DesktopProgressToast />));
    expect(container.querySelector(".cn-progress-toast-modal-layer")).not.toBeNull();
    expect(container.querySelector(".cn-progress-toast")?.textContent).toContain("处理中");

    await act(async () => dismiss_toast(id));
    expect(container.querySelector(".cn-progress-toast-modal-layer")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(container.querySelector(".cn-progress-toast-modal-layer")).toBeNull();
    expect(container.querySelector(".cn-progress-toast")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
