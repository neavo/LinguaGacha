import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const created_windows: FakeBrowserWindow[] = [];

/** 以原生事件语义验证日志窗口的所有权和引用释放。 */
class FakeBrowserWindow extends EventEmitter {
  visible = false;
  destroyed = false;

  constructor() {
    super();
    created_windows.push(this);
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
  });

  it("加载期间共用同一个窗口，绘制后可关闭和重新打开", async () => {
    const { LogWindowHost } = await import("./log-window-host");
    const host = new LogWindowHost({
      createWindowOptions: () => ({}),
      loadWindow: vi.fn(),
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
      loadWindow: vi.fn(),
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
