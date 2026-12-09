import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { create_reusable_window_runner } from "./window-task";

afterEach(() => vi.useRealTimers());

/** 构造可控关闭时机的假 BrowserWindow，用于验证原生事件与回收契约。 */
function create_fake_window(options: { autoClose?: boolean } = {}) {
  const auto_close = options.autoClose ?? true;
  const window = new EventEmitter();
  const contents = new EventEmitter();
  let destroyed = false;
  const destroy = vi.fn(() => {
    if (destroyed) return;
    destroyed = true;
    if (auto_close) queueMicrotask(() => window.emit("closed"));
  });
  Object.assign(window, { webContents: contents, isDestroyed: () => destroyed, destroy });
  return {
    window: window as unknown as BrowserWindow,
    emitter: window,
    contents,
    destroy,
  };
}

it.each(["cancel", "timeout", "close", "crash"])(
  "%s 中断悬挂阶段并等待窗口关闭，迟到结果不执行下一阶段",
  async (cause) => {
    vi.useFakeTimers();
    // 由测试手动触发原生 closed，区分请求销毁与实际回收。
    const fake = create_fake_window({ autoClose: false });
    const runner = create_reusable_window_runner({
      timeoutMs: 100,
      create: () => fake.window,
    });
    const controller = new AbortController();
    const pending = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const next = vi.fn(async () => undefined);
    const result = runner.run(controller.signal, async (_win, step) => {
      try {
        await step("script", () => pending.promise);
        await step("next", next);
      } finally {
        finished.resolve();
      }
    });
    const rejected = expect(result).rejects.toThrow();
    let settled = false;
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    if (cause === "cancel") controller.abort(new Error("cancelled"));
    else if (cause === "timeout") await vi.advanceTimersByTimeAsync(100);
    else if (cause === "close") {
      fake.destroy();
      fake.emitter.emit("closed");
    } else fake.contents.emit("render-process-gone", {}, { reason: "crashed" });
    if (cause !== "close") {
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      fake.emitter.emit("closed");
    }
    await rejected;
    expect(fake.destroy).toHaveBeenCalledTimes(1);
    pending.resolve();
    await finished.promise;
    expect(next).not.toHaveBeenCalled();
    expect(fake.contents.listenerCount("render-process-gone")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("可复用窗口运行器连续复用单窗口、排队取消即刻返回、崩溃或取消后重建，dispose 统一回收", async () => {
  const created: ReturnType<typeof create_fake_window>[] = [];
  const setup = vi.fn(async () => undefined);
  const onDispose = vi.fn(async () => undefined);
  const runner = create_reusable_window_runner({
    timeoutMs: 1000,
    create: () => {
      const next = create_fake_window();
      created.push(next);
      return next.window;
    },
    setup,
    onDispose,
  });

  // 连续两次正常任务共用同一窗口，仅初始化一次。
  const first = await runner.run(undefined, async (win, step) => {
    await step("work", async () => "ok1");
    return win;
  });
  const second = await runner.run(undefined, async (win, step) => {
    await step("work", async () => "ok2");
    return win;
  });
  expect(first).toBe(second);
  expect(created).toHaveLength(1);
  expect(setup).toHaveBeenCalledTimes(1);
  expect(created[0]!.destroy).not.toHaveBeenCalled();

  // 排队中的任务取消立即返回，不等待也不干扰当前活动任务。
  const activeGate = Promise.withResolvers<void>();
  const activeStarted = Promise.withResolvers<void>();
  let activeDone = false;
  const active = runner
    .run(undefined, async (_win, step) => {
      await step("active", () => {
        activeStarted.resolve();
        return activeGate.promise;
      });
    })
    .finally(() => {
      activeDone = true;
    });
  await activeStarted.promise;
  const queuedController = new AbortController();
  const queued = runner.run(queuedController.signal, async () => "queued");
  queuedController.abort(new Error("queued-cancel"));
  await expect(queued).rejects.toThrow("queued-cancel");
  expect(activeDone).toBe(false);
  activeGate.resolve();
  await active;
  expect(created).toHaveLength(1);

  // 空闲期渲染进程崩溃时自动丢弃旧窗口，下次任务自动重建。
  created[0]!.contents.emit("render-process-gone", {}, { reason: "crashed" });
  expect(created[0]!.destroy).toHaveBeenCalledTimes(1);
  await runner.run(undefined, async (_win, step) => step("work", async () => "rebuilt"));
  expect(created).toHaveLength(2);
  expect(setup).toHaveBeenCalledTimes(2);

  // 活动任务取消立即销毁当前窗口，后续任务重建新窗口。
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const aborted = runner.run(controller.signal, async (_win, step) => {
    await step("hang", () => {
      started.resolve();
      return pending.promise;
    });
  });
  await started.promise;
  controller.abort(new Error("stop"));
  await expect(aborted).rejects.toThrow("stop");
  expect(created[1]!.destroy).toHaveBeenCalledTimes(1);
  pending.resolve();

  await runner.run(undefined, async (_win, step) => step("work", async () => "after-cancel"));
  expect(created).toHaveLength(3);
  expect(created[2]!.destroy).not.toHaveBeenCalled();

  // dispose 幂等回收空闲热窗口、执行清理回调、暴露 disposed 并拒绝后续调用。
  expect(runner.disposed).toBe(false);
  await Promise.all([runner.dispose(), runner.dispose()]);
  expect(runner.disposed).toBe(true);
  expect(created[2]!.destroy).toHaveBeenCalledTimes(1);
  expect(onDispose).toHaveBeenCalledTimes(1);
  await expect(runner.run(undefined, async () => "nope")).rejects.toThrow();
});
