import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocaleContext } from "@frontend/app/locale/locale-context";
import { DesktopToaster } from "./desktop-toaster";
import * as notifications from "./desktop-toast";

let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));

  await act(async () =>
    root.render(
      <LocaleContext value={{ locale: "zh-CN", t: (key) => key }}>
        <DesktopToaster />
      </LocaleContext>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("相同错误只显示一次，悬停暂停计时，移出后自动关闭", async () => {
  await act(async () => {
    notifications.push_error_toast("读取失败 …", new Error("runtime busy"));
    notifications.push_error_toast("读取失败 …", new Error("runtime busy"));
  });
  expect(document.querySelectorAll(".cn-toast")).toHaveLength(1);

  const toast_el = document.querySelector(".cn-toast")!;
  await act(async () => {
    toast_el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(document.querySelectorAll(".cn-toast")).toHaveLength(1);

  await act(async () => {
    toast_el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(document.querySelectorAll(".cn-toast")).toHaveLength(0);
});

it("操作通知等待用户处理，执行一次后关闭", async () => {
  const retry = vi.fn();
  await act(async () => {
    notifications.push_error_toast("刷新失败 …", new Error("boom"), {
      action: { label: "重试", onClick: retry },
    });
  });
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(document.querySelectorAll(".cn-toast")).toHaveLength(1);

  await act(async () => {
    document.querySelector<HTMLButtonElement>(".cn-toast__action")!.click();
  });
  expect(retry).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(document.querySelectorAll(".cn-toast")).toHaveLength(0);
});

it("状态通知按同一 ID 更新，只有任务能关闭", async () => {
  const options = { id: "task", dismissible: false };
  await act(async () => {
    notifications.push_toast("warning", "等待", options);
    notifications.push_toast("warning", "重试", options);
  });
  const toast = document.querySelector<HTMLElement>(".cn-toast")!;
  expect(toast.textContent).toBe("重试");
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  await act(async () => toast.focus());
  await act(async () =>
    toast.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(toast.isConnected).toBe(true);
  await act(async () => notifications.dismiss_toast(options.id));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(document.querySelector(".cn-toast")).toBeNull();
});
