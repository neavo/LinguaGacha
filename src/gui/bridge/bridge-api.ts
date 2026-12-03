import type { AppLanguage, Locale } from "../../domain/app-language";
import type {
  DesktopAttentionNotification,
  DesktopBackendApiInfo,
  DesktopPathPickResult,
  DesktopRendererDiagnosticsPayload,
  DesktopShellInfo,
  DesktopUpdateDownloadProgress,
  DesktopUpdateDownloadRequest,
  DesktopUpdateDownloadResult,
  DesktopUpdateInfo,
  DesktopUpdateLaunchRequest,
  DesktopUpdateLaunchResult,
  ResolvedThemeMode,
} from "./bridge-types";

export const DESKTOP_BRIDGE_GLOBAL_NAME = "desktopApp"; // preload 只通过这个全局名暴露桌面能力，renderer 不直接接触 Electron 或 Node

export interface DesktopBridgeApi {
  readonly initialAppLanguage: AppLanguage;
  rendererReady: () => void;
  readonly appVersion: string; // 启动期固定版本，标题栏与更新检查共用
  shell: DesktopShellInfo; // 宿主壳层快照只在 preload 初始化时生成，renderer 按快照渲染标题栏安全区
  backendApi: DesktopBackendApiInfo; // Backend API 地址由 main 创建窗口时注入，renderer 不读取环境变量或猜测端口
  getPathForFile: (file: File) => string; // 文件路径解析必须留在 preload，避免 renderer 获得泛化文件系统能力
  setTitleBarTheme: (theme_mode: ResolvedThemeMode) => void; // 标题栏主题同步只暴露明暗两态，main 负责转换成原生 overlay 配色
  setAppLocale: (locale: Locale) => void; // 用主窗口已加载的语言更新原生菜单
  minimizeToTray: () => Promise<void>;
  requestUserAttention: (notification?: DesktopAttentionNotification) => Promise<boolean>; // 宿主选择闪烁或静音通知，返回值决定前端是否播放提示音
  quitApp: () => Promise<void>; // 应用退出必须回到 main 统一收尾 Backend 生命周期
  openLogWindow: () => Promise<void>; // 日志窗口单例由 main 持有，renderer 只发起显隐请求
  onWindowCloseRequest: (callback: () => void) => () => void; // 主窗口关闭确认由 renderer 展示 UI，main 只发送请求事件
  reportRendererDiagnostics: (payload: DesktopRendererDiagnosticsPayload) => void; // renderer 崩溃前的轻量黑匣子面包屑留在 main，避免依赖崩溃瞬间 HTTP 上报
  revealPath: (targetPath: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>; // 外链统一交给 main，再由系统外部处理程序处理
  checkUpdate: () => Promise<DesktopUpdateInfo | null>; // main 独占双源检查和内部下载快照
  downloadUpdate: (
    request: DesktopUpdateDownloadRequest,
    on_progress: (progress: DesktopUpdateDownloadProgress) => void,
  ) => Promise<DesktopUpdateDownloadResult>; // 更新包下载、路径写入和环境判断留在 main，renderer 只接收进度快照
  launchUpdate: (request: DesktopUpdateLaunchRequest) => Promise<DesktopUpdateLaunchResult>; // 复制并启动更新器后由 main 进入统一退出链路
  pickProjectFilePath: (default_path?: string) => Promise<DesktopPathPickResult>; // 打开已有工程可指定起始目录，最终路径由 main 确认
  pickProjectSavePath: (default_name: string) => Promise<DesktopPathPickResult>; // 工程保存路径由 renderer 给出默认名，main 负责系统对话框确认
  pickSourceFilePaths: () => Promise<DesktopPathPickResult>; // 来源文件入口允许多选，格式识别留给后端
  pickDirectory: (default_path?: string) => Promise<DesktopPathPickResult>; // 目录选择可带入默认路径，最终路径由 main 确认
  pickGlossaryImportFilePath: () => Promise<DesktopPathPickResult>; // 术语导入导出只暴露路径选择，具体格式读写由业务流程处理
  pickGlossaryExportPath: (default_name: string) => Promise<DesktopPathPickResult>; // main 确认共享基名，业务同步写出 JSON 与 XLSX
  pickPromptImportFilePath: () => Promise<DesktopPathPickResult>; // Prompt 导入导出只暴露纯文本路径选择，不让 renderer 触碰 Node 文件 API
  pickPromptExportFilePath: () => Promise<DesktopPathPickResult>; // Prompt 导出路径由 main 保存对话框确认，renderer 不直接访问文件系统
  pickGameFontFilePath: () => Promise<DesktopPathPickResult>; // 修改游戏字体只开放后端可读取内部名称的字体格式
  pickGameExecutablePath: () => Promise<DesktopPathPickResult>; // 游戏以启动程序定位，后端据此识别引擎与封装
  pickSourceDirectoryPath: () => Promise<DesktopPathPickResult>; // 来源目录入口只返回目录
}
