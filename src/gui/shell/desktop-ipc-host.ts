import type { DesktopTrayHost } from "./desktop-tray-host";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { stat } from "node:fs/promises";
import { GAME_FONT_INPUT_EXTENSIONS } from "../../shared/game-font";
import { pick_save_path } from "./path-dialog";

import {
  IPC_CHANNEL_OPEN_EXTERNAL_URL,
  IPC_CHANNEL_REVEAL_PATH,
  IPC_CHANNEL_OPEN_LOG_WINDOW,
  IPC_CHANNEL_PICK_PATH,
  IPC_CHANNEL_QUIT_APP,
  IPC_CHANNEL_MINIMIZE_TO_TRAY,
  IPC_CHANNEL_APP_LOCALE,
  IPC_CHANNEL_REQUEST_USER_ATTENTION,
  IPC_CHANNEL_RENDERER_DIAGNOSTICS,
  IPC_CHANNEL_TITLE_BAR_THEME,
  IPC_CHANNEL_UPDATE_CHECK_RELEASE,
  IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
  IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
  IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER,
} from "../gui-ipc-contract";
import {
  type DesktopAttentionNotification,
  type DesktopPathPickIpcRequest,
  type DesktopPathPickResult,
  type DesktopRendererDiagnosticsPayload,
  type DesktopUpdateDownloadIpcRequest,
  type DesktopUpdateDownloadProgress,
  type DesktopUpdateDownloadResult,
  type DesktopUpdateInfo,
  type DesktopUpdateLaunchRequest,
  type DesktopUpdateLaunchResult,
  type ResolvedThemeMode,
} from "../bridge/bridge-types";
import { type LogWindowHost } from "./log-window-host";
import { sync_title_bar_overlay } from "./desktop-window-host";
import {
  type AppLanguage,
  LOCALES,
  resolve_app_locale,
  type Locale,
} from "../../domain/app-language";
import { create_text_resolver, type TextResolver } from "../../shared/i18n";

export type DesktopIpcHandlerOptions = {
  trayHost: Pick<DesktopTrayHost, "hide" | "isHidden" | "notify" | "setLocale"> | null;
  getMainWindow: () => BrowserWindow | null;
  getLogWindowHost: () => LogWindowHost | null;
  recordRendererDiagnostics: (
    sender: Electron.WebContents,
    payload: DesktopRendererDiagnosticsPayload,
  ) => void; // 诊断载荷由 main 注册器统一清洗，IPC 层只保持 sender 归属
  readAppLanguage: () => Promise<AppLanguage>; // 原生系统对话框文案必须跟随当前应用语言
  updateService: {
    check_update: () => Promise<DesktopUpdateInfo | null>;
    download_release: (
      request: DesktopUpdateDownloadIpcRequest,
      report_progress: (progress: DesktopUpdateDownloadProgress) => void,
    ) => Promise<DesktopUpdateDownloadResult>;
    launch_berserker: (request: DesktopUpdateLaunchRequest) => Promise<DesktopUpdateLaunchResult>;
  };
};

/**
 * 注册 preload 暴露给 renderer 的桌面宿主能力
 */
export function register_desktop_ipc_handlers(options: DesktopIpcHandlerOptions): void {
  // renderer 主题变化通过 preload 转发到 main，再同步给原生标题栏 Overlay
  ipcMain.on(IPC_CHANNEL_TITLE_BAR_THEME, (event, theme_mode: ResolvedThemeMode) => {
    sync_title_bar_overlay(BrowserWindow.fromWebContents(event.sender), theme_mode);
  });

  // renderer 运行态面包屑写入 main 内存，覆盖 Chromium 原生崩溃时 HTTP 上报来不及发出的场景
  ipcMain.on(
    IPC_CHANNEL_RENDERER_DIAGNOSTICS,
    (event, payload: DesktopRendererDiagnosticsPayload) => {
      options.recordRendererDiagnostics(event.sender, payload);
    },
  );

  ipcMain.on(IPC_CHANNEL_APP_LOCALE, (_event, locale: Locale) => {
    if (LOCALES.includes(locale)) options.trayHost?.setLocale(locale);
  });
  ipcMain.handle(IPC_CHANNEL_MINIMIZE_TO_TRAY, (event) => {
    const win = options.getMainWindow();
    if (win && !win.isDestroyed() && win.webContents === event.sender) options.trayHost?.hide(win);
  });
  ipcMain.handle(
    IPC_CHANNEL_REQUEST_USER_ATTENTION,
    (event, notification?: DesktopAttentionNotification) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return false;
      const { trayHost } = options;
      const hiddenToTray = trayHost?.isHidden(win);
      if (!hiddenToTray) {
        if (win.isFocused()) return false;
        win.flashFrame(true);
      }
      if (hiddenToTray || win.isMinimized()) trayHost?.notify(notification);
      return true; // 允许前端播放提示音，系统通知自身静音。
    },
  );

  // 窗口确认和托盘菜单都经 `before-quit` 等待后端收尾。
  ipcMain.handle(IPC_CHANNEL_QUIT_APP, () => app.quit());

  // 侧栏日志入口只触发宿主显隐，日志数据仍由日志页面通过 SSE 订阅
  ipcMain.handle(IPC_CHANNEL_OPEN_LOG_WINDOW, async () => {
    options.getLogWindowHost()?.toggle(await options.readAppLanguage());
  });

  // 外链统一交给系统外部处理程序；URL 语义与可用性由宿主和系统处理
  ipcMain.handle(IPC_CHANNEL_OPEN_EXTERNAL_URL, async (_event, url: string) => {
    await shell.openExternal(url);
  });

  // Windows 可能为已删除路径打开无关目录，先让文件系统返回真实失败。
  ipcMain.handle(IPC_CHANNEL_REVEAL_PATH, async (_event, targetPath: unknown) => {
    if (typeof targetPath !== "string" || targetPath.trim() === "")
      throw new TypeError("A file path is required.");
    await stat(targetPath);
    shell.showItemInFolder(targetPath);
  });

  ipcMain.handle(IPC_CHANNEL_UPDATE_CHECK_RELEASE, async () => {
    return await options.updateService.check_update();
  });

  // 更新包下载和进度只在 main 执行，renderer 通过 request_id 消费自身那一次进度。
  ipcMain.handle(
    IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
    async (event, request: DesktopUpdateDownloadIpcRequest) => {
      return await options.updateService.download_release(request, (progress) => {
        event.sender.send(IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS, progress);
      });
    },
  );

  // 更新退出由 GUI 组合根统一编排，IPC 只转发请求。
  ipcMain.handle(
    IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER,
    async (_event, request: DesktopUpdateLaunchRequest) => {
      return await options.updateService.launch_berserker(request);
    },
  );

  ipcMain.handle(IPC_CHANNEL_PICK_PATH, async (_event, request: DesktopPathPickIpcRequest) => {
    return pick_path(options, request);
  });
}

/**
 * 系统文件选择器不经过 renderer，本地化文案在打开瞬间读取当前设置。
 */
async function create_dialog_text_resolver(
  options: DesktopIpcHandlerOptions,
): Promise<TextResolver> {
  return create_text_resolver(resolve_app_locale(await options.readAppLanguage()));
}

/**
 * .lg 是项目文件的唯一桌面选择入口，和导入源文件选择保持分离。
 */
function build_project_file_filters(t: TextResolver): Electron.FileFilter[] {
  return [
    {
      name: `${t("app.native_file_filter.project")} (*.lg)`,
      extensions: ["lg"],
    },
  ];
}

/**
 * 术语导入只开放当前 Backend 能稳定解析的结构化格式。
 */
function build_glossary_import_file_filters(t: TextResolver): Electron.FileFilter[] {
  return [
    {
      name: t("app.native_file_filter.supported_json_xlsx_files"),
      extensions: ["json", "xlsx"],
    },
    {
      name: t("app.native_file_filter.json_files"),
      extensions: ["json"],
    },
    {
      name: t("app.native_file_filter.excel_files"),
      extensions: ["xlsx"],
    },
  ];
}

/**
 * 保存对话框只选择共享基名，不决定最终导出格式。
 */
function build_glossary_export_file_filters(t: TextResolver): Electron.FileFilter[] {
  return [
    {
      name: t("app.native_file_filter.supported_json_xlsx_files"),
      extensions: ["json", "xlsx"],
    },
  ];
}

/**
 * Prompt 只以纯文本进出，避免主进程承担格式转换。
 */
function build_prompt_file_filters(t: TextResolver): Electron.FileFilter[] {
  return [
    {
      name: t("app.native_file_filter.supported_txt_files"),
      extensions: ["txt"],
    },
  ];
}

/**
 * 把 renderer 的路径选择意图集中翻译为 Electron 原生对话框参数。
 */
async function pick_path(
  options: DesktopIpcHandlerOptions,
  request: DesktopPathPickIpcRequest,
): Promise<DesktopPathPickResult> {
  const main_window = options.getMainWindow();
  switch (request.kind) {
    case "source-directory":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openDirectory"],
      });
    case "project-file": {
      let directory = request.default_directory;
      if (request.default_path) {
        try {
          if ((await stat(request.default_path)).isDirectory()) directory = request.default_path;
        } catch (error) {
          // 固定目录可能已被移动或删除，失效时沿用全局最近目录。
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            (error.code !== "ENOENT" && error.code !== "ENOTDIR")
          )
            throw error;
        }
      }
      return pick_open_path(main_window, directory, {
        properties: ["openFile"],
        filters: build_project_file_filters(await create_dialog_text_resolver(options)),
      });
    }
    case "project-save":
      return pick_save_path(
        main_window,
        request.default_directory,
        request.default_name,
        build_project_file_filters(await create_dialog_text_resolver(options)),
      );
    case "source-files":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openFile", "multiSelections"],
      });
    case "directory":
      return pick_open_path(
        main_window,
        typeof request.default_path === "string" && request.default_path !== ""
          ? request.default_path
          : request.default_directory,
        { properties: ["openDirectory", "createDirectory"] },
      );
    case "glossary-import":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openFile"],
        filters: build_glossary_import_file_filters(await create_dialog_text_resolver(options)),
      });
    case "glossary-export":
      return pick_save_path(
        main_window,
        request.default_directory,
        request.default_name,
        build_glossary_export_file_filters(await create_dialog_text_resolver(options)),
      );
    case "prompt-import":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openFile"],
        filters: build_prompt_file_filters(await create_dialog_text_resolver(options)),
      });
    case "prompt-export":
      return pick_save_path(
        main_window,
        request.default_directory,
        "",
        build_prompt_file_filters(await create_dialog_text_resolver(options)),
      );
    case "game-font-file":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openFile"],
        filters: [
          {
            name: (await create_dialog_text_resolver(options))("app.native_file_filter.font_files"),
            extensions: [...GAME_FONT_INPUT_EXTENSIONS],
          },
        ],
      });
    case "game-executable":
      return pick_open_path(main_window, request.default_directory, {
        properties: ["openFile"],
        filters: [
          {
            name: (await create_dialog_text_resolver(options))(
              "app.native_file_filter.executable_files",
            ),
            extensions: ["exe"],
          },
        ],
      });
    default:
      throw new TypeError("Unsupported desktop path picker kind.");
  }
}

/**
 * 打开文件或目录选择框，统一返回 preload 能安全传递的轻量结果对象
 */
async function pick_open_path(
  main_window: BrowserWindow | null,
  default_path: string | null,
  options: Electron.OpenDialogOptions,
): Promise<DesktopPathPickResult> {
  const dialog_options =
    default_path === null || default_path === ""
      ? options
      : { ...options, defaultPath: default_path };
  const result =
    main_window === null
      ? await dialog.showOpenDialog(dialog_options)
      : await dialog.showOpenDialog(main_window, dialog_options);
  return {
    canceled: result.canceled || result.filePaths.length === 0,
    paths: result.filePaths,
  };
}
