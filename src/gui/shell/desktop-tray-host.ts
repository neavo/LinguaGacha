import { Menu, nativeImage, Notification, Tray, type BrowserWindow } from "electron";
import type { Locale } from "../../domain/app-language";
import { create_text_resolver } from "../../shared/i18n";
import type { DesktopAttentionNotification, DesktopPlatform } from "../bridge/bridge-types";

const MAC_TRAY_ICON_SIZE = 18;
const BALLOON_TITLE_LIMIT = 63;
const BALLOON_BODY_LIMIT = 255;

// Windows 的原生缓冲区按 UTF-16 单元计数，截断后去掉落单的高代理项。
function balloon_text(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

/** Windows 和 macOS 的常驻托盘持有菜单、窗口隐藏记录和系统通知。 */
export class DesktopTrayHost {
  private readonly tray: Tray;
  private activeNotification: Notification | null = null; // 保留最近一条 macOS 通知，供点击恢复或下一次替换。
  private hiddenWindow: BrowserWindow | null = null;

  constructor(
    iconPath: string,
    private readonly platform: DesktopPlatform,
    private readonly onOpen: () => void,
    private readonly onQuit: () => void,
    locale: Locale,
  ) {
    const icon = nativeImage.createFromPath(iconPath);
    this.tray = new Tray(
      platform === "darwin"
        ? icon.resize({ width: MAC_TRAY_ICON_SIZE, height: MAC_TRAY_ICON_SIZE })
        : icon,
    );
    this.tray.setToolTip("LinguaGacha");
    this.setLocale(locale);
    if (platform === "win32") {
      this.tray.on("click", onOpen);
      this.tray.on("balloon-click", onOpen);
    }
  }

  /** 语言切换时替换原生菜单。 */
  setLocale(locale: Locale): void {
    const t = create_text_resolver(locale);
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t("app.action.open"), click: this.onOpen },
        { label: t("app.action.quit"), click: this.onQuit },
      ]),
    );
  }

  /** 仅记录主动隐藏的主窗口，启动时的不可见窗口不产生系统通知。 */
  hide(win: BrowserWindow): void {
    if (this.hiddenWindow === win) return;
    this.hiddenWindow = win;
    // 系统恢复和崩溃诊断都可能直接显示窗口。
    win.once("show", () => {
      this.hiddenWindow = null;
    });
    win.hide();
  }

  isHidden(win: BrowserWindow): boolean {
    return this.hiddenWindow === win;
  }

  /** 正文缺失时仍由调用方播放提示音。 */
  notify(payload?: DesktopAttentionNotification): void {
    if (typeof payload?.body !== "string") return;
    const body = payload.body.trim();
    if (!body) return;
    const title = (typeof payload.title === "string" && payload.title.trim()) || "LinguaGacha";
    if (this.platform === "win32") {
      // 便携发行包没有安装器注册的快捷方式，使用常驻托盘投递通知。
      this.tray.displayBalloon({
        title: balloon_text(title, BALLOON_TITLE_LIMIT),
        content: balloon_text(body, BALLOON_BODY_LIMIT),
        noSound: true,
      });
    } else if (Notification.isSupported()) {
      this.activeNotification?.close();
      const notification = new Notification({ title, body, silent: true });
      this.activeNotification = notification;
      notification.once("click", this.onOpen);
      notification.show();
    }
  }

  dispose(): void {
    this.activeNotification?.close();
    this.tray.destroy();
  }
}
