import { create_text_resolver } from "../../shared/i18n";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import { DesktopTrayHost } from "./desktop-tray-host";

const native = vi.hoisted(() => ({
  menu: vi.fn(),
  balloon: vi.fn(),
  destroy: vi.fn(),
  notification: vi.fn(),
  show: vi.fn(),
  close: vi.fn(),
}));
const tray = new EventEmitter();
let notification: EventEmitter;
vi.mock("electron", () => ({
  nativeImage: { createFromPath: () => ({ resize: vi.fn() }) },
  Menu: { buildFromTemplate: (items: unknown) => items },
  Tray: class {
    on = tray.on.bind(tray);
    setToolTip = vi.fn();
    setContextMenu = native.menu;
    displayBalloon = native.balloon;
    destroy = native.destroy;
  },
  Notification: class {
    private readonly events = new EventEmitter();
    once = this.events.once.bind(this.events);
    static isSupported = () => true;
    constructor(options: unknown) {
      native.notification(options);
      notification = this.events;
    }
    show = native.show;
    close = native.close;
  },
}));

beforeEach(() => {
  tray.removeAllListeners();
  vi.clearAllMocks();
});

it("Windows 常驻菜单随语言更新，通知与托盘点击均恢复窗口", () => {
  const open = vi.fn(),
    quit = vi.fn();
  const host = new DesktopTrayHost("icon.png", "win32", open, quit, "zh-CN");
  host.setLocale("en-US");
  const t = create_text_resolver("en-US");
  expect(native.menu).toHaveBeenLastCalledWith([
    { label: t("app.action.open"), click: open },
    { label: t("app.action.quit"), click: quit },
  ]);
  host.notify({ title: " ", body: "a".repeat(254) + "😀" });
  expect(native.balloon).toHaveBeenCalledWith({
    title: "LinguaGacha",
    content: "a".repeat(254),
    noSound: true,
  });
  tray.emit("click");
  tray.emit("balloon-click");
  expect(open).toHaveBeenCalledTimes(2);
  const win = Object.assign(new EventEmitter(), { hide: vi.fn() });
  const window = win as unknown as BrowserWindow;
  expect(host.isHidden(window)).toBe(false);
  host.hide(window);
  expect(win.hide).toHaveBeenCalledOnce();
  expect(host.isHidden(window)).toBe(true);
  win.emit("show");
  expect(host.isHidden(window)).toBe(false);
  host.dispose();
  expect(native.destroy).toHaveBeenCalledOnce();
});

it("macOS 菜单接管托盘点击，静音通知可恢复窗口并随宿主释放", () => {
  const open = vi.fn();
  const host = new DesktopTrayHost("icon.png", "darwin", open, vi.fn(), "en-US");
  tray.emit("click");
  expect(open).not.toHaveBeenCalled();
  host.notify({ title: "First", body: "One" });
  host.notify({ title: "Second", body: "Two" });
  expect(native.notification).toHaveBeenLastCalledWith({
    title: "Second",
    body: "Two",
    silent: true,
  });
  expect(native.show).toHaveBeenCalledTimes(2);
  notification.emit("click");
  expect(open).toHaveBeenCalledOnce();
  host.dispose();
  expect(native.close).toHaveBeenCalledTimes(2);
});
