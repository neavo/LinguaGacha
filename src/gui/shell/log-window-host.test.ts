import { afterEach, describe, expect, it, vi } from "vitest";

type Listener = () => void;

const created_windows: FakeBrowserWindow[] = [];

class FakeBrowserWindow {
  visible = false;
  destroyed = false;
  once_listeners = new Map<string, Listener[]>();

  constructor() {
    created_windows.push(this);
  }

  once(event_name: string, listener: Listener): void {
    const listeners = this.once_listeners.get(event_name) ?? [];
    listeners.push(listener);
    this.once_listeners.set(event_name, listeners);
  }

  emit(event_name: string): void {
    for (const listener of this.once_listeners.get(event_name) ?? []) {
      listener();
    }
    this.once_listeners.delete(event_name);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  show(): void {
    this.visible = true;
  }

  close(): void {
    this.destroyed = true;
    this.emit("closed");
  }
}

vi.mock("electron", () => {
  return {
    BrowserWindow: FakeBrowserWindow,
  };
});

describe("日志窗口宿主", () => {
  afterEach(() => {
    created_windows.length = 0;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("加载期间共用同一个窗口，绘制后可关闭和重新打开", async () => {
    const { LogWindowHost } = await import("./log-window-host");
    const host = new LogWindowHost({
      createWindowOptions: () => ({}),
      loadTarget: vi.fn(),
      registerWindow: vi.fn(),
    });

    host.toggle("JA");
    host.toggle("JA");
    expect(created_windows).toHaveLength(1);
    const first = created_windows[0]!;
    expect(first.visible).toBe(false);
    first.emit("ready-to-show");
    expect(first.visible).toBe(true);

    host.toggle("JA");
    expect(first.destroyed).toBe(true);
    host.toggle("JA");
    expect(created_windows).toHaveLength(2);
  });

  it("旧窗口延迟关闭事件不会清理新日志窗口引用", async () => {
    const { LogWindowHost } = await import("./log-window-host");
    const host = new LogWindowHost({
      createWindowOptions: () => ({}),
      loadTarget: vi.fn(),
      registerWindow: vi.fn(),
    });

    host.toggle("JA");
    const first_window = created_windows[0];
    if (first_window !== undefined) {
      first_window.destroyed = true;
    }
    host.toggle("JA");
    first_window?.emit("closed");
    host.toggle("JA");

    expect(created_windows).toHaveLength(2);
    expect(created_windows[1]?.destroyed).toBe(false);
  });
});
