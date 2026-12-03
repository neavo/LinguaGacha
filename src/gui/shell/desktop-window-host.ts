import { app, BrowserWindow, nativeTheme, type BrowserWindowConstructorOptions } from "electron";
import path from "node:path";
import { build_app_version_argument } from "../bridge/app-version";

import { build_backend_api_base_url_argument } from "../../shared/backend-api";
import type { AppLanguage } from "../../domain/app-language";
import {
  APP_LANGUAGE_ARGUMENT,
  IPC_CHANNEL_RENDERER_READY,
  IPC_CHANNEL_WINDOW_CLOSE_REQUEST,
} from "../gui-ipc-contract";
import { resolve_title_bar_overlay_theme, uses_title_bar_overlay } from "./shell-contract";
import type { DesktopPlatform, ResolvedThemeMode } from "../bridge/bridge-types";
import { LogWindowHost } from "./log-window-host";
import type { BackendRuntimeDiagnosticLevel } from "../../shared/backend-runtime";
import type { LocaleKey } from "../../shared/i18n";
import { try_show_native_error_dialog } from "./native-error-dialog";
import type { RendererProcessDiagnosticsRegistry } from "./renderer-process-diagnostics";
import { register_text_context_menu } from "./text-context-menu";

const FIRST_FRAME_TIMEOUT_MS = 800;
const RENDERER_AUTO_RELOAD_WINDOW_MS = 60_000;
const RENDERER_AUTO_RELOAD_MAX_ATTEMPTS = 2; // 连续崩溃时限制静默重载，避免无限重启页面。
const NON_RECOVERABLE_RENDERER_EXIT_REASONS = new Set<Electron.RenderProcessGoneDetails["reason"]>([
  "launch-failed",
  "integrity-failure",
]);
const WINDOW_STANDARD_WIDTH = 1280; // 与旧桌面版 AppFluentWindow 对齐，后续 Electron UI 也以 1280 x 800 作为标准开发基线
const WINDOW_STANDARD_HEIGHT = 800;
const DEVTOOLS_TOGGLE_KEY = "F12"; // 主窗口隐藏菜单栏后，开发态仍保留显式快捷键作为 DevTools 唯一稳定入口
const DEVTOOLS_TOGGLE_WITH_MODIFIER_KEY = "i";
// 与 Ctrl/Cmd + Shift 组合，触发 Chromium 元素检查。
const DEVTOOLS_INSPECT_WITH_MODIFIER_KEY = "c";
const PRELOAD_ENTRY_FILE_NAME = "preload.cjs"; // 沙箱 preload 使用 CJS，产物名须与开发态和发布态输出一致。
const DEVTOOLS_ENTER_INSPECT_MODE_SCRIPT = `
(() => {
  const devtools_api = window.DevToolsAPI

  if (devtools_api && typeof devtools_api.enterInspectElementMode === 'function') {
    devtools_api.enterInspectElementMode()
    return true
  } else {
    return false
  }
})()
`; // Chromium 的 inspect element 能力只暴露在 DevTools 前端里，需要注入脚本间接触发

const RENDERER_DEV_SERVER_URL = process.env["ELECTRON_RENDERER_URL"] ?? null; // electron-vite 在开发态通过 ELECTRON_RENDERER_URL 暴露唯一权威的 renderer dev server 地址

type WindowHostOptions = {
  desktopBundleDir: string;
  backendApiBaseUrl: string;
  appVersion: string;
  rendererDiagnostics: RendererProcessDiagnosticsRegistry;
  recordHostDiagnostic: HostDiagnosticReporter;
};

type MainWindowHostOptions = WindowHostOptions & {
  language: AppLanguage;
  shouldBypassCloseConfirmation: () => boolean;
  onClosed: () => void;
};

type HostDiagnosticReporter = (args: {
  level: BackendRuntimeDiagnosticLevel;
  messageKey: LocaleKey;
  context?: Record<string, unknown>;
}) => Promise<void>;

/**
 * 开发态暴露 Chromium 调试端口，方便 Playwright 直接附着现有 Electron 实例
 */
export function configure_development_remote_debugging(): void {
  if (is_development_mode()) {
    app.commandLine.appendSwitch("remote-debugging-port", "9222");
  }
}

/**
 * 配置窗口静态资源根目录，让开发态和发布态复用同一套窗口配置
 */
export function configure_renderer_public_path(desktop_bundle_dir: string): void {
  process.env.VITE_PUBLIC = is_development_mode()
    ? path.join(process.cwd(), "public")
    : resolve_renderer_dist(desktop_bundle_dir);
}

/**
 * 创建日志窗口宿主，并把窗口事件、DevTools 和日志页面入口 注入进去
 */
export function create_log_window_host(options: WindowHostOptions): LogWindowHost {
  return new LogWindowHost({
    createWindowOptions: (language) => {
      return create_window_options(
        options.desktopBundleDir,
        options.backendApiBaseUrl,
        options.appVersion,
        language,
      );
    },
    loadWindow: (target_window) => {
      load_window(target_window, { ...options, kind: "log" });
    },
  });
}

/**
 * 创建主工作台窗口，并把启动加载、关闭确认和运行期保护事件都挂到同一处
 */
export function create_main_window(options: MainWindowHostOptions): BrowserWindow {
  const main_window = new BrowserWindow(
    create_window_options(
      options.desktopBundleDir,
      options.backendApiBaseUrl,
      options.appVersion,
      options.language,
    ),
  );
  main_window.on("closed", () => {
    // 主窗口关闭后的跨窗口联动由 gui-entry.ts 注入，避免本模块反向持有日志窗口状态
    options.onClosed();
  });

  // 两个信号可能任意先到。超时也允许打开故障现场，迟到信号不能再次唤起窗口。
  let native_ready = false;
  let renderer_ready = false;
  let finished = false;
  const finish = (): void => {
    finished = true;
    clearTimeout(deadline);
  };
  const show = (): void => {
    if (finished) return;
    finish();
    main_window.show();
  };
  const deadline = setTimeout(show, FIRST_FRAME_TIMEOUT_MS);
  main_window.once("closed", finish);
  main_window.once("show", finish); // 故障显窗后应取消启动计时器。
  main_window.once("ready-to-show", () => {
    native_ready = true;
    if (renderer_ready) show();
  });
  main_window.webContents.ipc.once(IPC_CHANNEL_RENDERER_READY, () => {
    renderer_ready = true;
    if (native_ready) show();
  });
  load_window(main_window, { ...options, kind: "main" });

  return main_window;
}

/**
 * 同步 renderer 主题到原生标题栏；不支持 Overlay 的平台保持自己的窗口策略
 */
export function sync_title_bar_overlay(
  target_window: BrowserWindow | null,
  theme_mode: ResolvedThemeMode,
): void {
  if (target_window === null) {
    return;
  }
  const theme = resolve_title_bar_overlay_theme(theme_mode);
  target_window.setBackgroundColor(theme.color);
  if (!uses_title_bar_overlay(process.platform as DesktopPlatform)) {
    return;
  }

  target_window.setTitleBarOverlay(theme);
}

/**
 * 判断当前是否由 renderer dev server 驱动，用来收口开发态专属能力
 */
function is_development_mode(): boolean {
  return Boolean(RENDERER_DEV_SERVER_URL);
}

/**
 * 发布态固定加载 build/dist，开发态由 dev server 接管页面入口
 */
function resolve_renderer_dist(desktop_bundle_dir: string): string {
  return path.join(desktop_bundle_dir, "..", "dist");
}

/**
 * 识别打开 / 关闭 DevTools 的开发态快捷键
 */
function is_devtools_shortcut(input: Electron.Input): boolean {
  const is_function_shortcut = input.type === "keyDown" && input.key === DEVTOOLS_TOGGLE_KEY;
  const is_modifier_shortcut =
    input.type === "keyDown" &&
    input.key.toLowerCase() === DEVTOOLS_TOGGLE_WITH_MODIFIER_KEY &&
    input.shift &&
    (input.control || input.meta);
  return is_function_shortcut || is_modifier_shortcut;
}

/**
 * 识别进入元素检查模式的开发态快捷键
 */
function is_devtools_inspect_shortcut(input: Electron.Input): boolean {
  const inspect_shortcut =
    input.type === "keyDown" &&
    input.key.toLowerCase() === DEVTOOLS_INSPECT_WITH_MODIFIER_KEY &&
    input.shift &&
    (input.control || input.meta);

  return inspect_shortcut;
}

/**
 * 等待 DevTools 前端真正加载完毕，确保后续能调用 Chromium 暴露的调试 API
 */
async function wait_for_devtools_contents(
  target_window: BrowserWindow,
): Promise<Electron.WebContents | null> {
  const current_devtools_contents = target_window.webContents.devToolsWebContents;

  if (current_devtools_contents !== null) {
    if (current_devtools_contents.isLoadingMainFrame()) {
      await new Promise<void>((resolve) => {
        current_devtools_contents.once("did-finish-load", () => {
          resolve();
        });
      });
    }
  } else {
    await new Promise<void>((resolve) => {
      target_window.webContents.once("devtools-opened", () => {
        resolve();
      });
      target_window.webContents.openDevTools();
    });
  }

  const ready_devtools_contents = target_window.webContents.devToolsWebContents;

  if (ready_devtools_contents !== null) {
    if (ready_devtools_contents.isLoadingMainFrame()) {
      await new Promise<void>((resolve) => {
        ready_devtools_contents.once("did-finish-load", () => {
          resolve();
        });
      });
    }
  }

  return ready_devtools_contents;
}

/**
 * 打开 DevTools 并切换元素检查模式，给无菜单栏窗口补足开发期调试入口
 */
async function open_devtools_and_toggle_inspect_mode(target_window: BrowserWindow): Promise<void> {
  const devtools_contents = await wait_for_devtools_contents(target_window);

  if (devtools_contents !== null) {
    try {
      // 直接调用 Chromium DevTools 前端提供的 API，复用浏览器自己的元素定位切换逻辑
      await devtools_contents.executeJavaScript(DEVTOOLS_ENTER_INSPECT_MODE_SCRIPT, true);
    } catch {
      // DevTools 关闭或其内部 API 不可用时，元素定位失败可忽略；应用窗口仍可继续使用。
    }
  }
}

/**
 * 只在开发态注册 DevTools 快捷键，发布态不暴露额外调试入口
 */
function register_development_devtools_shortcut(target_window: BrowserWindow): void {
  if (is_development_mode()) {
    // 开发态窗口隐藏了菜单栏，需要显式补一个 DevTools 入口，避免调试能力只能靠默认菜单兜底
    target_window.webContents.on("before-input-event", (event, input) => {
      if (is_devtools_shortcut(input)) {
        event.preventDefault();
        target_window.webContents.toggleDevTools();
      } else if (is_devtools_inspect_shortcut(input)) {
        event.preventDefault();
        void open_devtools_and_toggle_inspect_mode(target_window);
      }
    });
  }
}

/**
 * 恢复最小化或隐藏的窗口，再移入前台。
 */
function show_window_if_hidden(target_window: BrowserWindow): void {
  if (target_window.isMinimized()) target_window.restore();
  if (!target_window.isVisible()) {
    target_window.show();
  }
  target_window.focus();
}

/**
 * 先接管窗口生命周期，再加载对应入口。主窗口恢复沿用同一个加载入口。
 */
function load_window(
  target_window: BrowserWindow,
  options: (MainWindowHostOptions & { kind: "main" }) | (WindowHostOptions & { kind: "log" }),
): void {
  const web_contents = target_window.webContents;
  const entry = options.kind === "main" ? "index.html" : "log-window.html";
  // 只有收到正常页面 did-finish-load 且未故障时，页面才能接管关闭确认。
  let renderer_status: "available" | "unavailable" | "failure_reported" = "unavailable";
  let active_entry_load: symbol | null = null; // 辨认迟到的加载拒绝，避免将取消误判为失败。
  let recent_reload_timestamps: number[] = [];

  const diagnostics = options.rendererDiagnostics.registerWindow(target_window, options.kind);
  register_development_devtools_shortcut(target_window);
  register_text_context_menu(target_window);

  /** 同一次主框架故障只记录和提示一次，错误页仍允许直接关闭。 */
  function report_main_frame_load_failure(context: Record<string, unknown>, message: string): void {
    if (renderer_status === "failure_reported" || target_window.isDestroyed()) return;
    active_entry_load = null;
    renderer_status = "failure_reported";
    void options.recordHostDiagnostic({
      level: "error",
      messageKey: "app.diagnostic.renderer.main_frame_load_failed",
      context,
    });
    show_window_if_hidden(target_window);
    try_show_native_error_dialog("LinguaGacha renderer failed to load", message);
  }

  /** 启动和重载共用页面入口，并处理未发出 did-fail-load 的拒绝。 */
  async function load_entry(): Promise<void> {
    const load = Symbol();
    active_entry_load = load;
    try {
      if (RENDERER_DEV_SERVER_URL) {
        await target_window.loadURL(new URL(entry, RENDERER_DEV_SERVER_URL).href);
      } else {
        await target_window.loadFile(
          path.join(resolve_renderer_dist(options.desktopBundleDir), entry),
        );
      }
    } catch (error) {
      if (active_entry_load !== load) return;
      const error_description = error instanceof Error ? error.message : String(error);
      report_main_frame_load_failure({ entry, error_description }, error_description);
    }
  }

  target_window.on("focus", () => {
    // requestUserAttention 只负责开始闪烁，窗口回到前台时由宿主统一停止
    target_window.flashFrame(false);
  });

  target_window.on("close", (event) => {
    if (
      options.kind === "log" ||
      renderer_status !== "available" ||
      options.shouldBypassCloseConfirmation() ||
      web_contents.isLoadingMainFrame()
    ) {
      active_entry_load = null; // 原生关闭可能先取消导航，再销毁窗口。
      return;
    }

    // 主窗口关闭由 renderer 展示确认 UI，避免原生弹窗和网页壳层出现两套体验
    event.preventDefault();
    show_window_if_hidden(target_window);
    web_contents.send(IPC_CHANNEL_WINDOW_CLOSE_REQUEST);
  });

  web_contents.on("did-finish-load", () => {
    // Chromium 内置错误页同样会结束加载，但无法处理应用的关闭确认。
    if (renderer_status === "failure_reported") return;
    active_entry_load = null;
    renderer_status = "available";
  });

  web_contents.on(
    "did-fail-load",
    (_event, error_code, error_description, validated_url, is_main_frame) => {
      const context = { error_code, error_description, validated_url };
      if (is_main_frame) {
        report_main_frame_load_failure(
          context,
          `url: ${validated_url}\nerror (${error_code}): ${error_description}`,
        );
      } else {
        void options.recordHostDiagnostic({
          level: "warning",
          messageKey: "app.diagnostic.renderer.subframe_load_failed",
          // 子框架失败不替换页面，先写入日志，避免误伤仍可交互的主应用
          context,
        });
      }
    },
  );

  web_contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || target_window.isDestroyed()) return;
    active_entry_load = null;
    if (renderer_status === "available") renderer_status = "unavailable";

    let recovery: "closed" | "auto_reload" | "stopped" = "closed";
    if (options.kind === "main") {
      const now = performance.now();
      recent_reload_timestamps = recent_reload_timestamps.filter(
        (timestamp) => now - timestamp <= RENDERER_AUTO_RELOAD_WINDOW_MS,
      );
      const can_reload =
        renderer_status !== "failure_reported" &&
        !NON_RECOVERABLE_RENDERER_EXIT_REASONS.has(details.reason) &&
        recent_reload_timestamps.length < RENDERER_AUTO_RELOAD_MAX_ATTEMPTS;
      recovery = can_reload ? "auto_reload" : "stopped";
      if (can_reload) recent_reload_timestamps.push(now);
    }

    void options.recordHostDiagnostic({
      level: "error",
      messageKey: "app.diagnostic.renderer.process_exited",
      context: {
        ...diagnostics.buildProcessGoneContext(details),
        recovery,
        ...(options.kind === "main" ? { recentReloadCount: recent_reload_timestamps.length } : {}),
      },
    });

    if (options.kind === "log") {
      target_window.close();
    } else if (recovery === "auto_reload") {
      void load_entry(); // 页面重新读取后端状态，隐藏到托盘的窗口保持隐藏。
    } else if (renderer_status !== "failure_reported") {
      renderer_status = "failure_reported";
      show_window_if_hidden(target_window);
      const exit_code_hex = (details.exitCode >>> 0).toString(16).toUpperCase();
      try_show_native_error_dialog(
        "LinguaGacha renderer process exited",
        `reason: ${details.reason}\nexitCode: 0x${exit_code_hex} (${details.exitCode})\n\nClose the window and restart LinguaGacha.`,
      );
    }
  });

  target_window.on("unresponsive", () => {
    if (target_window.isDestroyed()) return;
    void options.recordHostDiagnostic({
      level: "error",
      messageKey: "app.diagnostic.renderer.window_unresponsive",
      // 失去响应时不自动重载，先记录宿主快照并拉前台，避免破坏用户尚未保存的页面状态
      context: diagnostics.buildUnresponsiveContext(),
    });
    show_window_if_hidden(target_window);
  });

  void load_entry();
}

/**
 * 创建所有窗口共享的原生能力配置，避免主窗口和日志窗口出现壳层策略分叉
 */
function create_window_options(
  desktop_bundle_dir: string,
  backend_api_base_url: string,
  app_version: string,
  language: AppLanguage,
): BrowserWindowConstructorOptions {
  // renderer 解析用户偏好前，窗口底色与原生按钮区共用本次系统主题快照。
  const title_bar_theme = resolve_title_bar_overlay_theme(
    nativeTheme.shouldUseDarkColors ? "dark" : "light",
  );
  const window_options: BrowserWindowConstructorOptions = {
    title: "LinguaGacha",
    width: WINDOW_STANDARD_WIDTH,
    height: WINDOW_STANDARD_HEIGHT,
    minWidth: WINDOW_STANDARD_WIDTH,
    minHeight: WINDOW_STANDARD_HEIGHT,
    show: false,
    backgroundColor: title_bar_theme.color,
    autoHideMenuBar: true,
    icon: resolve_window_icon_path(desktop_bundle_dir),
    webPreferences: {
      preload: path.join(desktop_bundle_dir, PRELOAD_ENTRY_FILE_NAME),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [
        build_backend_api_base_url_argument(backend_api_base_url),
        build_app_version_argument(app_version),
        APP_LANGUAGE_ARGUMENT + language,
      ],
      sandbox: true,
    },
  };

  if (process.platform === "darwin") {
    // macOS 优先沿用系统原生 inset 布局，避免网页壳层再额外模拟右侧镜像留白
    window_options.titleBarStyle = "hiddenInset";
  } else if (uses_title_bar_overlay(process.platform as DesktopPlatform)) {
    // Windows 和 Linux 通过 Overlay 把原生控制按钮保留下来，避免沦为纯网页外壳
    window_options.titleBarStyle = "hidden";
    window_options.titleBarOverlay = title_bar_theme;
  } else {
    // 未知平台兜底为真正无边框，至少保证自定义壳层策略仍然成立
    window_options.frame = false;
  }

  return window_options;
}

export function resolve_window_icon_path(desktop_bundle_dir: string): string {
  return path.join(
    process.env.VITE_PUBLIC ?? resolve_renderer_dist(desktop_bundle_dir),
    "icon.png",
  );
}
