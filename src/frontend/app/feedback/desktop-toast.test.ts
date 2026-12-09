import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as notifications from "./desktop-toast";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), dismiss: vi.fn(), getToasts: () => [] },
}));

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  notifications.dismiss_toast();
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
});

it("模态进度延迟 250ms 展示，重复关闭仍保留 1s，短任务完成后不闪现", async () => {
  await expect(
    notifications.run_modal_progress_toast({ message: "处理中", task: async () => "完成" }),
  ).resolves.toBe("完成");
  await vi.advanceTimersByTimeAsync(250);
  expect(notifications.read_progress_toast()).toBeNull();

  const id = notifications.push_progress_toast({ message: "处理中", presentation: "modal" });
  await vi.advanceTimersByTimeAsync(249);
  expect(notifications.read_progress_toast()?.shown_at).toBeNull();
  await vi.advanceTimersByTimeAsync(51);
  expect(notifications.read_progress_toast()?.shown_at).not.toBeNull();

  notifications.dismiss_toast(id);
  await vi.advanceTimersByTimeAsync(500);
  notifications.dismiss_toast(id);
  await vi.advanceTimersByTimeAsync(449);
  expect(notifications.read_progress_toast()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(notifications.read_progress_toast()).toBeNull();
});

it("新任务接管进度后，旧任务关闭与延时计时不能关闭当前任务", async () => {
  const previous = notifications.push_progress_toast({ message: "旧任务", presentation: "modal" });
  await vi.advanceTimersByTimeAsync(250);
  const shown_at = notifications.read_progress_toast()?.shown_at;
  notifications.dismiss_toast(previous);
  await vi.advanceTimersByTimeAsync(100);

  const current = notifications.push_progress_toast({ message: "当前任务", presentation: "modal" });
  expect(notifications.read_progress_toast()).toMatchObject({ owner_token: current, shown_at });
  notifications.dismiss_toast(previous);
  await vi.advanceTimersByTimeAsync(1000);
  expect(notifications.read_progress_toast()).toMatchObject({ owner_token: current, shown_at });

  notifications.dismiss_toast(current);
  expect(notifications.read_progress_toast()).toBeNull();
});

it("模态任务在延迟展示前后超时均立即拒绝并按时序收尾", async () => {
  for (const timeout_ms of [100, 400]) {
    const pending = notifications.run_modal_progress_toast({
      message: "处理中",
      task: () => new Promise<never>(() => undefined),
      timeout_ms,
    });
    const rejection = expect(pending).rejects.toBeInstanceOf(
      notifications.ModalProgressToastTimeoutError,
    );
    await vi.advanceTimersByTimeAsync(timeout_ms);
    await rejection;
    if (timeout_ms > 250) {
      expect(notifications.read_progress_toast()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1250 - timeout_ms);
    }
    expect(notifications.read_progress_toast()).toBeNull();
  }
});
