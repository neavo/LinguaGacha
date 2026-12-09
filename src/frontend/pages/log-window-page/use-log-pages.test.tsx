import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOG_POLL_INTERVAL_MS, type LogPage } from "@shared/log";
import { useLogPages } from "./use-log-pages";

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  dates: vi.fn(),
  toast: vi.fn(),
  t: (key: string) => key,
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  read_log_page: mocks.page,
  read_log_dates: mocks.dates,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: mocks.t }),
}));

function page(line: number, date = "20260913"): LogPage {
  return {
    status: "ready",
    entries: [
      {
        id: `${date}:${String(line)}`,
        date,
        line,
        revision: "rev",
        created_at: "2026-09-13T00:00:00Z",
        level: "info",
        source: "test",
        message_preview: String(line),
        message_length: 1,
      },
    ],
    before: { date, line: line - 1, revision: "rev" },
    after: { date, line, revision: "rev" },
    has_more: false,
  };
}

describe("useLogPages", () => {
  let root: Root;
  let container: HTMLDivElement;
  let current: ReturnType<typeof useLogPages>;

  function Probe() {
    current = useLogPages(null);
    return <div>{current.entries.map((entry) => entry.id).join(",")}</div>;
  }

  async function mount(available_dates = ["20260913", "20260912"]): Promise<void> {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    mocks.dates.mockResolvedValue(available_dates);
    mocks.page.mockResolvedValue(page(10));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<Probe />));
  }

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it("空目录不发分页，发现文件后锁定日期且刷新目录/恢复可见不跨日，同日重读保留旧摘要", async () => {
    await mount([]);
    expect(current.date).toBeNull();
    expect(mocks.page).not.toHaveBeenCalled();

    mocks.dates.mockResolvedValue(["20260913"]);
    await act(async () => {
      await current.refresh_dates();
    });
    expect(current.date).toBe("20260913");
    expect(mocks.page).toHaveBeenCalledExactlyOnceWith(
      { date: "20260913", direction: "latest" },
      expect.any(AbortSignal),
    );

    mocks.dates.mockResolvedValue(["20260914", "20260913", "20260912"]);
    await act(async () => {
      await current.refresh_dates();
    });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(current.date).toBe("20260913");
    expect(current.dates[0]).toBe("20260914");
    expect(mocks.page.mock.calls.every(([req]) => req.date === "20260913")).toBe(true);

    const old_entries = current.entries;
    const pending = Promise.withResolvers<LogPage>();
    mocks.page.mockReturnValueOnce(pending.promise);
    await act(async () => current.refresh());
    expect(current.loading).toBe(true);
    expect(current.entries).toBe(old_entries);
    await act(async () =>
      pending.resolve({ status: "ready", entries: [], before: null, after: null, has_more: false }),
    );
    expect(current.entries).toEqual([]);
    expect(current.loading).toBe(false);
  });

  it("串行增量补读不重叠，隐藏暂停恢复续读，文件过期保留日期不隐式切换", async () => {
    await mount();
    const pending = Promise.withResolvers<LogPage>();
    mocks.page.mockReturnValueOnce(pending.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS);
    });
    expect(mocks.page).toHaveBeenLastCalledWith(
      { date: "20260913", direction: "after", cursor: page(10).after },
      expect.any(AbortSignal),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS * 4);
    });
    expect(mocks.page).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(page(20)));
    expect(current.entries.map((e) => e.line)).toEqual([10, 20]);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS * 4);
    });
    expect(mocks.page).toHaveBeenCalledTimes(2);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    mocks.page.mockResolvedValue({ ...page(20), entries: [] });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(mocks.page).toHaveBeenLastCalledWith(
      { date: "20260913", direction: "after", cursor: page(20).after },
      expect.any(AbortSignal),
    );

    mocks.dates.mockResolvedValue(["20260914"]);
    mocks.page.mockResolvedValue({
      status: "expired",
      entries: [],
      before: null,
      after: null,
      has_more: false,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS);
    });
    expect(current.expired).toBe(true);
    expect(current.date).toBe("20260913");
    expect(current.dates).toEqual(["20260914"]);
    expect(current.entries).toEqual([]);
  });

  it("增量期间滚动仅排队一次，历史加载防重入且失败仅提示并可重试", async () => {
    await mount();
    const poll = Promise.withResolvers<LogPage>();
    mocks.page.mockReturnValueOnce(poll.promise);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS);
    });
    await act(async () => {
      current.load_older();
      current.load_older();
    });
    expect(mocks.page).toHaveBeenCalledTimes(2);

    const older = Promise.withResolvers<LogPage>();
    mocks.page.mockReturnValueOnce(older.promise);
    await act(async () => {
      poll.resolve({ ...page(10), entries: [] });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.page).toHaveBeenCalledTimes(3);
    expect(mocks.page.mock.calls.at(-1)![0].direction).toBe("before");
    await act(async () => current.load_older());
    expect(mocks.page).toHaveBeenCalledTimes(3);

    await act(async () => older.reject(new Error("read failed")));
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.read_failed",
      expect.any(Error),
    );
    expect(current.failed).toBe(false);

    mocks.page.mockResolvedValueOnce(page(1));
    await act(async () => current.load_older());
    expect(current.entries.map((e) => e.line)).toEqual([1, 10]);
  });

  it("历史检查发现游标失效递增重置并重读，轮询失败保留游标且刷新恢复跟随", async () => {
    await mount();
    mocks.page.mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS);
    });
    expect(current.failed).toBe(true);
    expect(current.entries).toHaveLength(1);

    mocks.page.mockResolvedValueOnce(page(1));
    await act(async () => current.load_older());
    const updated = page(10);
    updated.entries[0]!.revision = "new";
    updated.entries[0]!.message_preview = "修改后的正文";
    updated.before!.revision = "new";
    updated.after!.revision = "new";
    mocks.page.mockResolvedValueOnce({
      status: "cursor_invalid",
      entries: [],
      before: null,
      after: null,
      has_more: false,
    });
    mocks.page.mockResolvedValue(updated);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_INTERVAL_MS + 1);
    });
    expect(current.reset_revision).toBe(1);
    expect(current.entries.map((e) => e.message_preview)).toEqual(["修改后的正文"]);
    expect(mocks.page.mock.calls.some(([req]) => req.direction === "check")).toBe(true);

    await act(async () => current.refresh());
    expect(mocks.page).toHaveBeenLastCalledWith(
      { date: "20260913", direction: "latest" },
      expect.any(AbortSignal),
    );
  });

  it("切换日期取消旧请求并忽略迟到成功与失败，卸载取消在途请求", async () => {
    await mount();
    const stale_older = Promise.withResolvers<LogPage>();
    mocks.page.mockReturnValueOnce(stale_older.promise);
    await act(async () => current.load_older());
    const old_signal = mocks.page.mock.calls.at(-1)![1] as AbortSignal;

    mocks.page.mockResolvedValue(page(30, "20260912"));
    await act(async () => current.select_date("20260912"));
    expect(old_signal.aborted).toBe(true);
    await act(async () => stale_older.reject(new Error("cancelled")));
    expect(current.following).toBe(true);
    expect(current.entries[0]?.date).toBe("20260912");
    expect(mocks.toast).not.toHaveBeenCalled();

    const latest_signal = mocks.page.mock.calls.at(-1)![1] as AbortSignal;
    act(() => root.unmount());
    expect(latest_signal.aborted).toBe(true);
  });
});
