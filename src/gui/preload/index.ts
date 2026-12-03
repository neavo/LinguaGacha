import { normalize_app_language } from "../../domain/app-language";
import { ipcRenderer, contextBridge, webUtils } from "electron";
import { resolve_app_version_from_argv } from "../bridge/app-version";

import {
  APP_LANGUAGE_ARGUMENT,
  IPC_CHANNEL_RENDERER_READY,
  IPC_CHANNEL_OPEN_EXTERNAL_URL,
  IPC_CHANNEL_REVEAL_PATH,
  IPC_CHANNEL_PICK_PATH,
  IPC_CHANNEL_QUIT_APP,
  IPC_CHANNEL_MINIMIZE_TO_TRAY,
  IPC_CHANNEL_APP_LOCALE,
  IPC_CHANNEL_RENDERER_DIAGNOSTICS,
  IPC_CHANNEL_OPEN_LOG_WINDOW,
  IPC_CHANNEL_TITLE_BAR_THEME,
  IPC_CHANNEL_UPDATE_CHECK_RELEASE,
  IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
  IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
  IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER,
  IPC_CHANNEL_WINDOW_CLOSE_REQUEST,
  IPC_CHANNEL_REQUEST_USER_ATTENTION,
} from "../gui-ipc-contract";
import { resolve_backend_api_base_url_from_argv } from "../../shared/backend-api";
import { resolve_desktop_shell_info } from "../shell/shell-contract";
import { DESKTOP_BRIDGE_GLOBAL_NAME, type DesktopBridgeApi } from "../bridge/bridge-api";
import type {
  DesktopPathPickIntent,
  DesktopPathPickIpcRequest,
  DesktopPathPickResult,
  DesktopPlatform,
  DesktopRendererDiagnosticsPayload,
  DesktopUpdateDownloadProgress,
  DesktopUpdateDownloadRequest,
  DesktopUpdateDownloadResult,
  DesktopUpdateLaunchRequest,
  DesktopUpdateLaunchResult,
  DesktopUpdateInfo,
  ResolvedThemeMode,
} from "../bridge/bridge-types";

// DESKTOP SHELL INFO 是模块级稳定契约，集中维护避免调用点散落魔术值。
const DESKTOP_SHELL_INFO = resolve_desktop_shell_info(process.platform as DesktopPlatform);
// CORE API BASE URL 是跨边界路径或地址契约，集中保存避免调用点散落魔术字符串。
const BACKEND_API_BASE_URL = resolve_backend_api_base_url_from_argv(process.argv);
let next_update_download_request_id = 0; // preload 本地递增，避免进度事件在多次下载之间串台
const LAST_DIALOG_DIRECTORY_STORAGE_KEY = "linguagacha:dialog:last-directory-workaround"; // 应用记录最近选择目录，供后续对话框复用

const DESKTOP_BRIDGE_API: DesktopBridgeApi = {
  initialAppLanguage: normalize_app_language(
    process.argv
      .find((arg) => arg.startsWith(APP_LANGUAGE_ARGUMENT))
      ?.slice(APP_LANGUAGE_ARGUMENT.length),
  ),
  rendererReady: () => ipcRenderer.send(IPC_CHANNEL_RENDERER_READY),
  appVersion: resolve_app_version_from_argv(process.argv),
  shell: DESKTOP_SHELL_INFO,
  backendApi: {
    baseUrl: BACKEND_API_BASE_URL,
  },
  /**
   * 暴露安全文件路径查询，避免 renderer 直接访问 Node
   */
  getPathForFile(file: File): string {
    // Electron 41 已移除 renderer 侧的 File.path，这里统一通过 preload 桥接官方替代接口
    return webUtils.getPathForFile(file);
  },
  /**
   * 同步标题栏主题，保持窗口外观由 preload 窄接口承接
   */
  setTitleBarTheme(theme_mode: ResolvedThemeMode): void {
    ipcRenderer.send(IPC_CHANNEL_TITLE_BAR_THEME, theme_mode);
  },
  async requestUserAttention(notification): Promise<boolean> {
    return ipcRenderer.invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification);
  },
  async minimizeToTray() {
    await ipcRenderer.invoke(IPC_CHANNEL_MINIMIZE_TO_TRAY);
  },
  setAppLocale(locale) {
    ipcRenderer.send(IPC_CHANNEL_APP_LOCALE, locale);
  },
  /**
   * 请求主进程退出应用，避免 renderer 直接触碰 Electron
   */
  async quitApp(): Promise<void> {
    await ipcRenderer.invoke(IPC_CHANNEL_QUIT_APP);
  },
  /**
   * 打开或聚焦日志窗口，保持窗口单例由 main 持有
   */
  async openLogWindow(): Promise<void> {
    await ipcRenderer.invoke(IPC_CHANNEL_OPEN_LOG_WINDOW);
  },
  /**
   * 订阅窗口关闭请求，确保 renderer 能参与保存确认
   */
  onWindowCloseRequest(callback: () => void): () => void {
    const listener = (): void => {
      callback();
    };
    ipcRenderer.on(IPC_CHANNEL_WINDOW_CLOSE_REQUEST, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNEL_WINDOW_CLOSE_REQUEST, listener);
    };
  },
  /**
   * 上报 renderer 轻量诊断面包屑，供 main 在进程级崩溃后补齐上下文
   */
  reportRendererDiagnostics(payload: DesktopRendererDiagnosticsPayload): void {
    ipcRenderer.send(IPC_CHANNEL_RENDERER_DIAGNOSTICS, payload);
  },
  /**
   * 委托主进程打开外链，避免页面直接调用 shell
   */
  async revealPath(targetPath: string): Promise<void> {
    await ipcRenderer.invoke(IPC_CHANNEL_REVEAL_PATH, targetPath);
  },
  async openExternalUrl(url: string): Promise<void> {
    await ipcRenderer.invoke(IPC_CHANNEL_OPEN_EXTERNAL_URL, url);
  },
  async checkUpdate(): Promise<DesktopUpdateInfo | null> {
    return ipcRenderer.invoke(IPC_CHANNEL_UPDATE_CHECK_RELEASE);
  },
  /**
   * 下载更新包并把 main 进度事件收口成单次回调
   */
  async downloadUpdate(
    request: DesktopUpdateDownloadRequest,
    on_progress: (progress: DesktopUpdateDownloadProgress) => void,
  ): Promise<DesktopUpdateDownloadResult> {
    const request_id = create_update_download_request_id();
    const listener = (
      _event: Electron.IpcRendererEvent,
      progress: DesktopUpdateDownloadProgress,
    ) => {
      if (progress.request_id === request_id) {
        on_progress(progress);
      }
    };
    ipcRenderer.on(IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS, listener);
    try {
      return await ipcRenderer.invoke(IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE, {
        ...request,
        request_id,
      });
    } finally {
      ipcRenderer.removeListener(IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS, listener);
    }
  },
  /**
   * 请求 main 复制并启动外部更新器
   */
  async launchUpdate(request: DesktopUpdateLaunchRequest): Promise<DesktopUpdateLaunchResult> {
    return ipcRenderer.invoke(IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER, request);
  },
  /** 显式目录与最近目录分别传给宿主，由宿主检查目录并选择起点。 */
  async pickProjectFilePath(default_path?: string): Promise<DesktopPathPickResult> {
    return invoke_path_picker({
      kind: "project-file",
      ...(default_path === undefined ? {} : { default_path }),
    });
  },
  async pickProjectSavePath(default_name: string): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "project-save", default_name });
  },
  async pickSourceFilePaths(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "source-files" });
  },
  /** 将默认目录交给宿主，复用最近目录和取消结果的处理。 */
  async pickDirectory(default_path?: string): Promise<DesktopPathPickResult> {
    return invoke_path_picker({
      kind: "directory",
      ...(default_path === undefined ? {} : { default_path }),
    });
  },
  async pickGlossaryImportFilePath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "glossary-import" });
  },
  async pickGlossaryExportPath(default_name: string): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "glossary-export", default_name });
  },
  async pickPromptImportFilePath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "prompt-import" });
  },
  async pickPromptExportFilePath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "prompt-export" });
  },
  /** 选择字体文件，格式筛选由宿主对话框负责。 */
  async pickGameFontFilePath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "game-font-file" });
  },
  /** 以启动程序定位游戏。 */
  async pickGameExecutablePath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "game-executable" });
  },
  /** 选择来源目录，并将目录本身作为后续选择的起点。 */
  async pickSourceDirectoryPath(): Promise<DesktopPathPickResult> {
    return invoke_path_picker({ kind: "source-directory" });
  },
};

/**
 * 所有路径选择在 preload 汇入同一 IPC，并在成功后更新浏览器本地最近目录。
 */
async function invoke_path_picker(intent: DesktopPathPickIntent): Promise<DesktopPathPickResult> {
  const request: DesktopPathPickIpcRequest = {
    ...intent,
    default_directory: read_last_dialog_directory(),
  };
  const result = await ipcRenderer.invoke(IPC_CHANNEL_PICK_PATH, request);
  const selected_path = result.paths[0];
  if (!result.canceled && selected_path !== undefined && selected_path !== "") {
    write_last_dialog_directory(
      is_directory_pick(intent) ? selected_path : parent_directory(selected_path),
    );
  }
  return result;
}

/** preload 沙箱内按两类分隔符取父目录，并保留 POSIX、盘符与 UNC 根语义。 */
function parent_directory(file_path: string): string {
  let end = file_path.length;
  while (end > 1 && (file_path[end - 1] === "/" || file_path[end - 1] === "\\")) end -= 1;
  const trimmed = file_path.slice(0, end);
  if (trimmed.length === 2 && trimmed[1] === ":" && file_path.length >= 3)
    return file_path.slice(0, 3);
  if (/^\\\\[^\\/]+[\\/][^\\/]+$/u.test(trimmed)) return trimmed;
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (separator < 0) return ".";
  if (separator === 0) return trimmed[0]!;
  if (separator === 2 && trimmed[1] === ":") return trimmed.slice(0, 3);
  return trimmed.slice(0, separator);
}

/** 目录选择结果直接保存，文件选择结果取其父目录。 */
function is_directory_pick(intent: DesktopPathPickIntent): boolean {
  return intent.kind === "directory" || intent.kind === "source-directory";
}

/** 恢复最近选择目录；存储不可用时交由宿主使用默认目录。 */
function read_last_dialog_directory(): string | null {
  try {
    const directory = localStorage.getItem(LAST_DIALOG_DIRECTORY_STORAGE_KEY);
    return directory === "" ? null : directory;
  } catch {
    return null; // 本地存储不可用不应阻断原生文件选择
  }
}

/** 成功选择后记录起始目录，供下一次原生对话框使用。 */
function write_last_dialog_directory(directory: string): void {
  try {
    localStorage.setItem(LAST_DIALOG_DIRECTORY_STORAGE_KEY, directory);
  } catch {
    // 最近目录是交互偏好，写入失败不影响本次选择结果
  }
}

/**
 * 创建单调递增的下载请求 id，避免暴露随机数依赖给 renderer。
 */
function create_update_download_request_id(): string {
  next_update_download_request_id += 1;
  return `update-download-${next_update_download_request_id.toString()}`;
}

contextBridge.exposeInMainWorld(DESKTOP_BRIDGE_GLOBAL_NAME, DESKTOP_BRIDGE_API);
