import { BrowserWindow, type BrowserWindowConstructorOptions } from "electron";
import type { AppLanguage } from "../../domain/app-language";

type LogWindowHostOptions = {
  createWindowOptions: (language: AppLanguage) => BrowserWindowConstructorOptions;
  loadTarget: (window: BrowserWindow) => void;
  registerWindow: (window: BrowserWindow) => void;
};

/** 管理侧栏共用的日志窗口。内容、筛选和订阅由日志页面持有。 */
export class LogWindowHost {
  private log_window: BrowserWindow | null = null;

  /** 复用桌面宿主的窗口配置与诊断。 */
  constructor(private readonly options: LogWindowHostOptions) {}

  /** 窗口首次绘制后显示。加载期间重复点击共用在途窗口。 */
  toggle(language: AppLanguage): void {
    const current = this.log_window;
    if (current && !current.isDestroyed()) {
      if (current.isVisible()) this.close();
      return;
    }

    const win = new BrowserWindow({ ...this.options.createWindowOptions(language), title: "Logs" });
    this.log_window = win;
    this.options.registerWindow(win);
    win.once("ready-to-show", () => {
      if (this.log_window === win) win.show();
    });
    win.once("closed", () => {
      if (this.log_window === win) this.log_window = null;
    });
    this.options.loadTarget(win);
  }

  /** 主窗口关闭时一并释放日志窗口。 */
  close(): void {
    const win = this.log_window;
    this.log_window = null;
    if (win && !win.isDestroyed()) win.close();
  }
}
