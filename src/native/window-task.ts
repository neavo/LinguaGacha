import type { BrowserWindow } from "electron";

/** 将单次任务拆分为受取消、超时与崩溃保护的有序宿主阶段。 */
export type WindowTaskStep = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/** 懒创建并串行复用单个隐藏 Chromium 窗口的运行器契约。 */
export interface ReusableWindowRunner {
  /** 运行器是否已进入销毁状态。 */
  readonly disposed: boolean;
  /** 串行调度一次窗口任务；排队取消立即返回，活动异常或取消销毁窗口后下次重建。 */
  run<T>(
    signal: AbortSignal | undefined,
    task: (window: BrowserWindow, step: WindowTaskStep) => Promise<T>,
  ): Promise<T>;
  /** 取消在途与排队任务、销毁空闲窗口并执行收尾回调；重复调用幂等。 */
  dispose(): Promise<void>;
}

/** 销毁指定窗口并等待原生 `closed` 事件结算，避免后续操作与旧进程争用。 */
async function destroy_window(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed()) return;
  const closed = new Promise<void>((resolve) => {
    window.once("closed", () => resolve());
  });
  window.destroy();
  await closed;
}

/** 单次任务独占窗口；正常完成保留窗口供复用，任何失败、取消或崩溃立即销毁并等待关闭。 */
async function run_window_task<T>(
  window: BrowserWindow,
  signal: AbortSignal,
  timeout_ms: number,
  run: (step: WindowTaskStep) => Promise<T>,
): Promise<T> {
  const lifetime = new AbortController(); // 超时和原生窗口退出共用终止信号
  const combined = AbortSignal.any([signal, lifetime.signal]); // 任一来源中止均立即打断当前阶段
  let stage = "start"; // 异常定位到最后进入的宿主阶段
  const stopped = Promise.withResolvers<never>(); // 结束当前阶段对 Electron 的等待
  /** 保留触发取消的一方提供的原因。 */
  const abort = () => stopped.reject(combined.reason);
  let is_closed = window.isDestroyed(); // 跟踪原生 closed 事件是否已结算
  let resolve_closed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolve_closed = resolve;
    if (is_closed) resolve();
  });
  const on_closed = () => {
    is_closed = true;
    lifetime.abort(new Error(`Window closed during ${stage}.`));
    resolve_closed();
  };
  if (!is_closed) window.once("closed", on_closed);
  /** renderer 崩溃也必须释放任务，避免后续请求留在队列中。 */
  const crashed = (_event: unknown, details: { reason: string }) => {
    lifetime.abort(new Error(`Renderer exited during ${stage}: ${details.reason}`));
  };
  window.webContents.once("render-process-gone", crashed);
  combined.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () =>
      lifetime.abort(new DOMException(`Window task timed out during ${stage}.`, "TimeoutError")),
    timeout_ms,
  );
  /** 执行前和结果交付前检查取消，防止迟到结果启动后续阶段。 */
  const step: WindowTaskStep = async (name, action) => {
    combined.throwIfAborted();
    stage = name;
    const value = await Promise.race([action(), stopped.promise]);
    combined.throwIfAborted();
    return value;
  };
  let failed = false;
  try {
    return await run(step);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearTimeout(timeout);
    combined.removeEventListener("abort", abort);
    window.webContents.removeListener("render-process-gone", crashed);
    if (failed || combined.aborted || is_closed || window.isDestroyed()) {
      if (!window.isDestroyed()) window.destroy();
      await closed;
    } else {
      window.removeListener("closed", on_closed);
    }
  }
}

/** 串行复用单个懒创建隐藏窗口；排队取消立即结算，异常或活动取消销毁窗口并在下次重建。 */
export function create_reusable_window_runner(options: {
  timeoutMs: number;
  create: () => BrowserWindow;
  setup?: (window: BrowserWindow, step: WindowTaskStep) => Promise<void>;
  onDispose?: () => Promise<void> | void;
}): ReusableWindowRunner {
  let tail: Promise<unknown> = Promise.resolve(); // 串行化全部窗口任务的队尾 Promise
  const lifetime = new AbortController(); // 宿主关闭信号，同时作为唯一的 disposed 状态源
  let reusable: BrowserWindow | null = null; // 当前空闲待复用的隐藏窗口
  let idle_cleanup: (() => void) | null = null; // 移除空闲窗口崩溃/关闭监听的清理函数
  let disposing: Promise<void> | null = null; // 共享单次 dispose 收尾，保证并发与重复调用幂等

  /** 移除空闲窗口监听器，准备移交给活动任务或销毁流程。 */
  const detach_idle = (): void => {
    idle_cleanup?.();
    idle_cleanup = null;
  };

  /** 监听空闲窗口意外退出或崩溃，及时清掉失效引用并回收窗口。 */
  const attach_idle = (window: BrowserWindow): void => {
    const reset = () => {
      if (reusable === window) reusable = null;
      detach_idle();
      if (!window.isDestroyed()) window.destroy();
    };
    window.once("closed", reset);
    window.webContents.once("render-process-gone", reset);
    idle_cleanup = () => {
      window.removeListener("closed", reset);
      window.webContents.removeListener("render-process-gone", reset);
    };
  };

  return {
    get disposed() {
      return lifetime.signal.aborted;
    },
    run: async (signal, task) => {
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      combined.throwIfAborted();
      const cancelled = Promise.withResolvers<never>();
      const cancel_queued = () => cancelled.reject(combined.reason);
      combined.addEventListener("abort", cancel_queued, { once: true });
      const result = tail.then(async () => {
        combined.removeEventListener("abort", cancel_queued);
        combined.throwIfAborted();
        detach_idle();
        const cached = reusable;
        reusable = null;
        const needs_setup = cached === null || cached.isDestroyed();
        const active = needs_setup ? options.create() : cached;
        const value = await run_window_task(active, combined, options.timeoutMs, async (step) => {
          if (needs_setup && options.setup) await options.setup(active, step);
          return await task(active, step);
        });
        if (!active.isDestroyed()) {
          if (lifetime.signal.aborted) {
            await destroy_window(active); // 覆盖任务刚完成与 dispose 同时到达的微任务窗口
          } else {
            reusable = active;
            attach_idle(active);
          }
        }
        return value;
      });
      tail = result.catch(() => undefined); // 调用者接收错误，队列继续服务后续任务。
      try {
        return await Promise.race([result, cancelled.promise]);
      } finally {
        combined.removeEventListener("abort", cancel_queued);
      }
    },
    dispose: () => {
      disposing ??= (async () => {
        lifetime.abort(new Error("Reusable window host disposed."));
        await tail;
        detach_idle();
        const current = reusable;
        reusable = null;
        try {
          if (current !== null) await destroy_window(current);
        } finally {
          await options.onDispose?.();
        }
      })();
      return disposing;
    },
  };
}
