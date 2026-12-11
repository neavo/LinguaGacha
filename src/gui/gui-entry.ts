import { DesktopTrayHost } from "./shell/desktop-tray-host";
import { supports_minimize_to_tray } from "./shell/shell-contract";
import {
  type AppLanguage,
  resolve_app_locale,
  resolve_system_app_language,
} from "../domain/app-language";
import { resolve_app_resources } from "../native/app-resources";
import { configure_app_proxy } from "../native/app-proxy";
import { ProxyHttpClient } from "../native/proxy-http-client";
import { app, BrowserWindow, crashReporter, session, shell } from "electron";
import path from "node:path";

import * as AppErrors from "../shared/error";
import { create_pdf_host } from "../native/pdf-host";
import { create_image_text_host } from "../native/image-text-host";
import { create_agent_image_host } from "../native/agent-image-host";
import type { BackendRuntimeReady } from "../shared/backend-runtime";
import { register_desktop_ipc_handlers } from "./shell/desktop-ipc-host";
import { pick_save_path } from "./shell/path-dialog";
import {
  configure_development_remote_debugging,
  configure_renderer_public_path,
  create_log_window_host,
  create_main_window,
  resolve_window_icon_path,
} from "./shell/desktop-window-host";
import { type LogWindowHost } from "./shell/log-window-host";
import { install_main_fatal_error_handler } from "./shell/main-fatal-error-handler";
import { try_show_native_error_dialog } from "./shell/native-error-dialog";
import { create_renderer_process_diagnostics_registry } from "./shell/renderer-process-diagnostics";
import { create_desktop_active_ping, type DesktopActivePing } from "./shell/desktop-active-ping";
import { DesktopUpdateService } from "./shell/desktop-update-service";
import { BackendRuntimeClient } from "./runtime/backend-runtime-client";
import { default_native_fs } from "../native/native-fs";

export interface GuiEntryOptions {
  desktopBundleDir: string; // 产品入口解析出的桌面 bundle 根目录
  backendRuntimeWorkerEntryUrl: URL;
}

/**
 * 启动 Electron GUI 入口。模块导入本身不注册 Electron 事件，便于顶层 index 分发 CLI。
 */
export function run_gui_entry(options: GuiEntryOptions): void {
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return;
  }
  let tray_host: DesktopTrayHost | null = null;
  const desktop_bundle_dir = options.desktopBundleDir;
  configure_renderer_public_path(desktop_bundle_dir);
  configure_development_remote_debugging();
  // 在创建子进程前启用 Crashpad，崩溃转储只保留在本机。
  crashReporter.start({
    productName: "LinguaGacha",
    uploadToServer: false,
    globalExtra: { component: "electron-renderer" },
  });
  const renderer_process_diagnostics = create_renderer_process_diagnostics_registry();

  let win: BrowserWindow | null = null; // 主窗口是桌面宿主的唯一工作台窗口，关闭后引用必须归零，避免 IPC 误用失效窗口
  let log_window_host: LogWindowHost | null = null; // 日志窗口由独立宿主管理，避免主窗口生命周期和日志诊断窗口互相持有复杂状态
  let desktop_update_service: DesktopUpdateService | null = null; // 更新下载和启动副作用只在 main 的单一服务入口执行
  let update_http_client: ProxyHttpClient | null = null; // 更新专用 HTTP/1.1 连接池，规避 Chromium HTTP/2 单连接多路复用限制
  let active_ping: DesktopActivePing | null = null; // 活跃上报与窗口焦点生命周期绑定，退出时统一取消
  let shutdown_promise: Promise<void> | null = null; // 所有退出请求等待同一次清理与退出动作

  /**
   * 原生目录打开失败沿宿主通道回传。
   */
  async function open_directory(path: string): Promise<void> {
    const error_message = await shell.openPath(path);
    if (error_message !== "") {
      throw new AppErrors.AppError("file.io_failed", {
        diagnostic_context: { path, reason: error_message },
      });
    }
  }

  const app_root = app.isPackaged ? path.dirname(process.execPath) : process.cwd();
  const app_resources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app_root,
  });
  if (app.isPackaged)
    void default_native_fs
      .remove_async(path.join(process.resourcesPath, "workspace"), { recursive: true, force: true })
      .catch((error: unknown) => console.warn("旧发行资源目录清理失败。", error));
  const pdf_host = create_pdf_host(app_resources);
  const image_text_host = create_image_text_host(app_resources);
  const agent_image_host = create_agent_image_host();
  const backend_runtime = new BackendRuntimeClient({
    workerEntryUrl: options.backendRuntimeWorkerEntryUrl,
    appRoot: app_root,
    defaultAppLanguage: resolve_system_app_language(app.getPreferredSystemLanguages()),
    resources: app_resources,
    pdfHost: pdf_host,
    imageTextHost: image_text_host,
    imageHost: agent_image_host,
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    openDirectory: open_directory,
    pickSavePath: async (default_name) => {
      const result = await pick_save_path(win, null, default_name, []);
      return result.canceled ? null : (result.paths[0] ?? null);
    },
    onUnexpectedExit: (error) => {
      try_show_native_error_dialog("LinguaGacha backend exited unexpectedly", error.message);
      void quit_app_after_backend_shutdown(1);
    },
  });
  // 窗口诊断失败不能形成新的 unhandled rejection。fatal 路径另行等待并兜底 stderr。
  const record_host_diagnostic: BackendRuntimeClient["recordHostDiagnostic"] = async (args) => {
    try {
      await backend_runtime.recordHostDiagnostic(args);
    } catch (error) {
      try {
        process.stderr.write(
          `[diagnostic] ${error instanceof Error ? error.message : String(error)}\n`,
        );
      } catch {
        // 诊断通道与 stderr 同时不可用时没有剩余安全出口，窗口业务仍继续。
      }
    }
  };

  /** 所有唤起入口共用启动快照；退出中的窗口不能再被显示或重建。 */
  function open_main_window(ready: BackendRuntimeReady, language: AppLanguage): void {
    if (shutdown_promise !== null) return;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      else if (!win.isVisible() && !tray_host?.isHidden(win)) return; // 启动中的隐藏窗口由首帧门槛负责。
      if (!win.isVisible()) win.show();
      if (process.platform === "darwin") app.focus({ steal: true });
      win.focus();
      return;
    }
    win = create_main_window({
      desktopBundleDir: desktop_bundle_dir,
      backendApiBaseUrl: ready.apiBaseUrl,
      appVersion: ready.appVersion,
      language,
      rendererDiagnostics: renderer_process_diagnostics,
      shouldBypassCloseConfirmation: () => shutdown_promise !== null,
      onClosed: () => {
        win = null;
        log_window_host?.close();
        // 常驻打印窗口不参与用户窗口生命周期，主窗口关闭仍进入统一退出路径。
        void quit_app_after_backend_shutdown(0);
      },
      recordHostDiagnostic: record_host_diagnostic,
    });
  }

  /**
   * 注册 renderer 可调用的桌面宿主桥接能力。
   */
  function register_runtime_ipc_handlers(
    update_service: DesktopUpdateService,
    app_version: string,
  ): void {
    register_desktop_ipc_handlers({
      trayHost: tray_host,
      getMainWindow: () => win,
      getLogWindowHost: () => log_window_host,
      recordRendererDiagnostics: renderer_process_diagnostics.recordRendererDiagnostics,
      readAppLanguage: () => backend_runtime.readAppLanguage(),
      updateService: {
        check_update: () => update_service.check_update(app_version),
        download_release: update_service.download_release.bind(update_service),
        launch_berserker: async (request) => {
          // 两阶段失败：准备失败抛回前端，应用仍可继续；进入收尾后关闭或启动失败弹原生框退出。
          const launch = await update_service.prepare_berserker(request);
          await quit_app_after_backend_shutdown(0, launch);
          return { status: "launched" };
        },
      },
    });
  }

  /**
   * 退出前先关闭 Backend，确保 Gateway、ProjectDatabase 和日志系统按顺序收尾。
   */
  function quit_app_after_backend_shutdown(
    exit_code: number,
    launch_update?: () => Promise<void>,
  ): Promise<void> {
    if (shutdown_promise !== null) return shutdown_promise;
    // 先保存 Promise 再清理，关闭窗口触发的重入请求共用同一次退出。
    shutdown_promise = Promise.resolve().then(async () => {
      try {
        const failures: unknown[] = [];
        // 逐项等待，任一资源释放失败仍继续清理后续资源。
        for (const close of [
          () => active_ping?.dispose(),
          () => backend_runtime.stop(),
          () => pdf_host.dispose(),
          () => image_text_host.dispose(),
          () => agent_image_host.dispose(),
          () => desktop_update_service?.dispose(),
          () => update_http_client?.dispose(),
          () => tray_host?.dispose(),
        ]) {
          try {
            await close();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Application resources could not close.");
        await launch_update?.();
      } catch (error) {
        exit_code = 1;
        try_show_native_error_dialog(
          "LinguaGacha failed to shut down",
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        app.exit(exit_code);
      }
    });
    return shutdown_promise;
  }

  install_main_fatal_error_handler({
    isAppShutdownInProgress: () => shutdown_promise !== null,
    quitAfterBackendShutdown: quit_app_after_backend_shutdown,
    getBackendRuntimeClient: () => backend_runtime,
  });

  // GPU、Utility 等子进程的退出独立于窗口渲染进程记录。
  app.on("child-process-gone", (_event, { type, reason, exitCode, serviceName, name }) => {
    if (reason === "clean-exit") return;
    void record_host_diagnostic({
      level: "error",
      messageKey: "app.diagnostic.lifecycle.child_process_exited",
      context: {
        type,
        reason,
        exitCode,
        ...(serviceName ? { serviceName } : {}),
        ...(name ? { name } : {}),
      },
    });
  });

  // 所有窗口关闭时进入应用退出。日志窗口也要一起收掉，避免诊断窗口单独存活。
  app.on("window-all-closed", () => {
    win = null;
    log_window_host?.close();
    app.quit();
  });

  // Electron 原生退出前拦截一次，用统一 Backend 收尾路径替代直接退出。
  app.on("before-quit", (event) => {
    event.preventDefault();
    void quit_app_after_backend_shutdown(0);
  });

  // Electron ready 后才能启动 Backend 和创建窗口，保证 app API 与原生资源都已可用。
  void app.whenReady().then(async () => {
    let backend_started = false; // 启动失败时，已就绪的后端负责记录诊断。
    try {
      await configure_app_proxy();
      const backend_start_result = await backend_runtime.start();
      backend_started = true;
      const http_client = new ProxyHttpClient(
        { resolveProxy: (url) => session.defaultSession.resolveProxy(url) },
        { redirects: "request" },
      );
      update_http_client = http_client;
      desktop_update_service = new DesktopUpdateService({
        appRoot: app_root,
        updateRootDir: backend_start_result.berserkerUpdateRootDir,
        // 发布检查、镜像探测与更新包下载沿用默认 Session 代理规则，并用独立 HTTP/1.1 连接池支持多连接分块。
        runtime: {
          fetch: (url, init) => http_client.fetch(url, init),
        },
      });
      await desktop_update_service.cleanup_berserker_version_dirs();
      const language = await backend_runtime.readAppLanguage();
      if (shutdown_promise !== null) return;
      const open = () => open_main_window(backend_start_result, language);
      if (supports_minimize_to_tray(process.platform)) {
        tray_host = new DesktopTrayHost(
          resolve_window_icon_path(desktop_bundle_dir),
          process.platform,
          open,
          () => app.quit(),
          resolve_app_locale(language),
        );
      }
      log_window_host = create_log_window_host({
        desktopBundleDir: desktop_bundle_dir,
        backendApiBaseUrl: backend_start_result.apiBaseUrl,
        appVersion: backend_start_result.appVersion,
        rendererDiagnostics: renderer_process_diagnostics,
        recordHostDiagnostic: record_host_diagnostic,
      });
      register_runtime_ipc_handlers(desktop_update_service, backend_start_result.appVersion);
      // 启动阶段由首次窗口负责显示，IPC 就绪后才允许外部请求重建窗口。
      app.on("second-instance", open);
      app.on("activate", open);
      open();
      if (app.isPackaged) {
        active_ping = create_desktop_active_ping({
          version: backend_start_result.appVersion,
          readLanguage: () => backend_runtime.readAppLanguage(),
        });
        // 仅在窗口获得焦点时检查跨日补报或冷却后有限补试，不设后台轮询。
        app.on("browser-window-focus", () => {
          void active_ping?.trigger();
        });
        void active_ping.trigger(language);
      }
    } catch (error) {
      try {
        if (!backend_started) {
          process.stderr.write(
            `[startup] ${error instanceof Error ? error.message : String(error)}\n`,
          );
        } else {
          await backend_runtime.recordHostDiagnostic({
            level: "error",
            messageKey: "app.diagnostic.lifecycle.app_start_failed",
            error,
          });
        }
      } catch (diagnostic_error) {
        try {
          process.stderr.write(
            `[startup] ${diagnostic_error instanceof Error ? diagnostic_error.message : String(diagnostic_error)}\n`,
          );
        } catch {
          // 启动失败已进入退出路径，stderr 不可用时也必须继续关闭 Backend。
        }
      }
      try {
        const message = error instanceof Error ? error.message : "The backend failed to start.";
        try_show_native_error_dialog("LinguaGacha failed to start", message);
      } finally {
        await quit_app_after_backend_shutdown(1);
      }
    }
  });
}
