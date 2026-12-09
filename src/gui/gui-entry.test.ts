import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { BackendRuntimeReady } from "../shared/backend-runtime";
import type { DesktopUpdateServiceOptions } from "./shell/desktop-update-service";
import type { DesktopIpcHandlerOptions } from "./shell/desktop-ipc-host";
import { run_gui_entry } from "./gui-entry";

const mocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const app_listeners = new Map<string, Listener>();
  const backend_instances: Record<string, unknown>[] = [];
  const ready: BackendRuntimeReady = {
    apiBaseUrl: "http://127.0.0.1:4567",
    berserkerUpdateRootDir: "E:/userdata/berserker",
    appVersion: "1.2.3",
  };
  const backend_start = vi.fn(async () => ready);
  const backend_stop = vi.fn(async () => undefined);
  const backend_read_language = vi.fn(async () => "ZH");
  const backend_record_diagnostic = vi.fn(async () => undefined);

  /** 以可控 ready 与 stop 替代线程，观察 GUI 的启动关闭顺序。 */
  class BackendRuntimeClient {
    /** 记录 GUI 注入的宿主能力，供测试调用真实适配器。 */
    constructor(readonly options: Record<string, unknown>) {
      backend_instances.push(options);
    }

    start = backend_start;
    stop = backend_stop;
    readAppLanguage = backend_read_language;
    recordHostDiagnostic = backend_record_diagnostic;
  }

  const launch_update = vi.fn(async () => undefined);
  const prepare_update = vi.fn(async () => launch_update);
  const dispose_pdf = vi.fn(async () => undefined);
  const dispose_update = vi.fn(async () => undefined);
  const dispose_update_http = vi.fn(async () => undefined);
  const proxy_http_fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response());
  const proxy_http_instances: Array<{
    resolver: { resolveProxy: (url: string) => Promise<string> };
    options: { redirects: "error" | "request" } | undefined;
  }> = [];
  /** 隔离更新专用 HTTP/1.1 代理客户端，校验装配参数与回收顺序。 */
  class ProxyHttpClient {
    constructor(
      resolver: { resolveProxy: (url: string) => Promise<string> },
      options?: { redirects: "error" | "request" },
    ) {
      proxy_http_instances.push({ resolver, options });
    }

    fetch = proxy_http_fetch;
    dispose = dispose_update_http;
  }
  const cleanup_updates = vi.fn(async () => undefined);
  const update_options: DesktopUpdateServiceOptions[] = [];
  /** 隔离更新下载和清理，只验证当前 GUI 的宿主装配。 */
  class DesktopUpdateService {
    /** 捕获更新器路径与网络端口。 */
    constructor(options: DesktopUpdateServiceOptions) {
      update_options.push(options);
    }

    cleanup_berserker_version_dirs = cleanup_updates;
    check_update = vi.fn();
    dispose = dispose_update;
    prepare_berserker = prepare_update;
    download_release = vi.fn();
  }

  return {
    packaged: false,
    get_path: vi.fn<() => string>(),
    lock: vi.fn(() => true),
    tray_dispose: vi.fn(),
    preferred_languages: vi.fn(() => ["fr-FR", "ja-JP"]),
    app_listeners,
    backend_instances,
    ready,
    backend_start,
    backend_stop,
    backend_read_language,
    backend_record_diagnostic,
    BackendRuntimeClient,
    DesktopUpdateService,
    ProxyHttpClient,
    proxy_http_instances,
    proxy_http_fetch,
    dispose_update_http,
    update_options,
    cleanup_updates,
    launch_update,
    prepare_update,
    dispose_pdf,
    dispose_update,
    app_exit: vi.fn(),
    app_quit: vi.fn(),
    configure_proxy: vi.fn(async (): Promise<void> => undefined),
    resolve_proxy: vi.fn(async () => "DIRECT"),
    session_fetch: vi.fn(async (_url: string, _init?: RequestInit) => new Response()),
    open_path: vi.fn(async () => ""),
    show_save_dialog: vi.fn(),
    configure_public_path: vi.fn(),
    configure_debugging: vi.fn(),
    start_crash_reporter: vi.fn(),
    create_main_window: vi.fn(() => ({ kind: "main" })),
    create_log_window_host: vi.fn(() => ({ close: vi.fn() })),
    register_ipc: vi.fn(),
    install_fatal_handler: vi.fn(),
    show_native_error: vi.fn(),
  };
});

vi.mock("electron", () => ({
  app: {
    requestSingleInstanceLock: mocks.lock,
    focus: vi.fn(),
    get isPackaged() {
      return mocks.packaged;
    },
    getPath: mocks.get_path,
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      mocks.app_listeners.set(event, listener);
    }),
    whenReady: vi.fn(() => Promise.resolve()),
    getPreferredSystemLanguages: mocks.preferred_languages,
    exit: mocks.app_exit,
    quit: mocks.app_quit,
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  crashReporter: { start: mocks.start_crash_reporter },
  session: {
    defaultSession: { fetch: mocks.session_fetch, resolveProxy: mocks.resolve_proxy },
  },
  shell: { openPath: mocks.open_path },
  dialog: { showSaveDialog: mocks.show_save_dialog },
}));
vi.mock("../native/pdf-host", () => ({
  create_pdf_host: () => Object.assign(vi.fn(), { dispose: mocks.dispose_pdf }),
}));
vi.mock("../native/app-proxy", () => ({ configure_app_proxy: mocks.configure_proxy }));
vi.mock("../native/proxy-http-client", () => ({ ProxyHttpClient: mocks.ProxyHttpClient }));
vi.mock("./runtime/backend-runtime-client", () => ({
  BackendRuntimeClient: mocks.BackendRuntimeClient,
}));
vi.mock("./shell/desktop-update-service", () => ({
  DesktopUpdateService: mocks.DesktopUpdateService,
}));
vi.mock("./shell/desktop-ipc-host", () => ({
  register_desktop_ipc_handlers: mocks.register_ipc,
}));
vi.mock("./shell/desktop-tray-host", () => ({
  DesktopTrayHost: class {
    dispose = mocks.tray_dispose;
  },
}));
vi.mock("./shell/desktop-window-host", () => ({
  resolve_window_icon_path: () => "icon.png",
  configure_renderer_public_path: mocks.configure_public_path,
  configure_development_remote_debugging: mocks.configure_debugging,
  create_main_window: mocks.create_main_window,
  create_log_window_host: mocks.create_log_window_host,
}));
vi.mock("./shell/main-fatal-error-handler", () => ({
  install_main_fatal_error_handler: mocks.install_fatal_handler,
}));
vi.mock("./shell/native-error-dialog", () => ({
  try_show_native_error_dialog: mocks.show_native_error,
}));
vi.mock("./shell/renderer-process-diagnostics", () => ({
  create_renderer_process_diagnostics_registry: () => ({
    recordRendererDiagnostics: vi.fn(),
  }),
}));

describe("run_gui_entry", () => {
  beforeEach(() => {
    mocks.app_listeners.clear();
    mocks.backend_instances.length = 0;
    mocks.update_options.length = 0;
    mocks.proxy_http_instances.length = 0;
    vi.clearAllMocks();
    mocks.preferred_languages.mockReturnValue(["fr-FR", "ja-JP"]);
    mocks.backend_start.mockResolvedValue(mocks.ready);
    mocks.backend_stop.mockResolvedValue(undefined);
    mocks.dispose_pdf.mockResolvedValue(undefined);
    mocks.dispose_update.mockResolvedValue(undefined);
    mocks.dispose_update_http.mockResolvedValue(undefined);
    mocks.configure_proxy.mockReset().mockResolvedValue(undefined);
  });

  it("第二个 GUI 实例在创建后端和注册窗口事件前退出", () => {
    mocks.lock.mockReturnValueOnce(false);
    run_gui_entry({
      desktopBundleDir: ".",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    expect(mocks.app_exit).toHaveBeenCalledWith(0);
    expect(mocks.backend_instances).toHaveLength(0);
  });

  it("等待代理配置完成才启动 Backend", async () => {
    const configured = Promise.withResolvers<void>();
    mocks.configure_proxy.mockReturnValueOnce(configured.promise);
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.configure_proxy).toHaveBeenCalledOnce());
    expect(mocks.backend_start).not.toHaveBeenCalled();
    expect(mocks.start_crash_reporter).toHaveBeenCalledWith(
      expect.objectContaining({ uploadToServer: false }),
    );
    configured.resolve();
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    expect(mocks.get_path).not.toHaveBeenCalled();
  });

  it("记录 Electron 子进程异常退出并忽略正常退出", async () => {
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());

    const child_process_gone = mocks.app_listeners.get("child-process-gone")!;
    child_process_gone({}, { type: "GPU", reason: "crashed", exitCode: 1, name: "" });
    child_process_gone({}, { type: "Utility", reason: "clean-exit", exitCode: 0 });

    expect(mocks.backend_record_diagnostic).toHaveBeenCalledExactlyOnceWith({
      level: "error",
      messageKey: "app.diagnostic.lifecycle.child_process_exited",
      context: { type: "GPU", reason: "crashed", exitCode: 1 },
    });
  });

  it("打包 GUI 启动后通过默认 Session 上报，跨日聚焦补报，退出取消在途请求", async () => {
    using dir = mkdtempDisposableSync(path.join(tmpdir(), "lg-gui-"));
    const pending = Promise.withResolvers<Response>();
    mocks.session_fetch
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockReturnValueOnce(pending.promise);
    mocks.packaged = true;
    mocks.get_path.mockReturnValue(dir.path);
    vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: dir.path } }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-03T15:59:59Z"));
      run_gui_entry({
        desktopBundleDir: dir.path,
        backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
      });
      await vi.waitFor(() => expect(mocks.session_fetch).toHaveBeenCalledOnce());
      expect(mocks.backend_read_language).toHaveBeenCalledOnce();

      // 跨过东八区零点后再次聚焦窗口，触发次日上报并在退出时取消在途请求。
      mocks.backend_read_language.mockResolvedValueOnce("EN");
      vi.setSystemTime(new Date("2026-12-03T16:00:01Z"));
      mocks.app_listeners.get("browser-window-focus")!();
      await vi.waitFor(() => expect(mocks.session_fetch).toHaveBeenCalledTimes(2));
      const request_body = mocks.session_fetch.mock.calls[1]![1]?.body;
      expect(typeof request_body).toBe("string");
      expect(JSON.parse(request_body as string)).toMatchObject({
        language: "EN",
      });
      const signal = mocks.session_fetch.mock.calls[1]![1]?.signal;
      expect(signal?.aborted).toBe(false);
      mocks.app_listeners.get("before-quit")!({ preventDefault: vi.fn() });
      await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(0));
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      pending.resolve(new Response(null, { status: 503 }));
      mocks.packaged = false;
      vi.unstubAllGlobals();
    }
  });

  it("代理配置失败阻止 Backend 启动并显示启动错误", async () => {
    mocks.preferred_languages.mockReturnValue(["pt-PT"]);
    mocks.configure_proxy.mockRejectedValueOnce(new Error("LG_PROXY invalid"));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(1));
    expect(mocks.backend_start).not.toHaveBeenCalled();
    expect(mocks.create_main_window).not.toHaveBeenCalled();
    expect(mocks.show_native_error).toHaveBeenCalledWith(
      "LinguaGacha failed to start",
      "LG_PROXY invalid",
    );
    expect(stderr).toHaveBeenCalledWith("[startup] LG_PROXY invalid\n");
    expect(mocks.dispose_pdf).toHaveBeenCalledOnce();
    expect(mocks.backend_read_language).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it("Backend ready 后以 Electron 默认会话装配更新器、IPC 和窗口", async () => {
    const worker_url = new URL("file:///backend-runtime-worker-entry.js");

    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: worker_url,
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());

    expect(mocks.backend_instances[0]).toMatchObject({
      defaultAppLanguage: "JA",
      workerEntryUrl: worker_url,
      appRoot: process.cwd(),
      resources: {
        builtinRoot: path.join(process.cwd(), "builtin"),
        fontsDirectory: path.join(process.cwd(), "public/fonts"),
        binDirectory: path.join(process.cwd(), "build/dev/resources/bin"),
        backendParsersDirectory: path.join(process.cwd(), "build/dev/resources/backend-parsers"),
        agentNpmCliDirectory: path.join(process.cwd(), "build/dev/resources/agent-npm-cli"),
        agentRuntimeDirectory: path.join(process.cwd(), "build/dev/resources/agent-runtime"),
      },
    });
    expect(mocks.update_options).toEqual([
      {
        appRoot: process.cwd(),
        updateRootDir: "E:/userdata/berserker",
        runtime: {
          fetch: expect.any(Function),
        },
      },
    ]);
    expect(mocks.proxy_http_instances).toHaveLength(1);
    expect(mocks.proxy_http_instances[0]?.options).toEqual({ redirects: "request" });
    await expect(
      mocks.proxy_http_instances[0]?.resolver.resolveProxy("https://example.com/update.zip"),
    ).resolves.toBe("DIRECT");
    expect(mocks.resolve_proxy).toHaveBeenCalledWith("https://example.com/update.zip");
    const update_fetch = mocks.update_options[0]?.runtime.fetch;
    if (update_fetch === undefined) throw new Error("缺少更新器 fetch。");
    const update_request_init = { method: "GET" };
    await update_fetch("https://example.com/update.zip", update_request_init);
    expect(mocks.proxy_http_fetch).toHaveBeenCalledWith(
      "https://example.com/update.zip",
      update_request_init,
    );
    expect(mocks.cleanup_updates).toHaveBeenCalledOnce();
    expect(mocks.create_log_window_host).toHaveBeenCalledWith(
      expect.objectContaining({ backendApiBaseUrl: "http://127.0.0.1:4567", appVersion: "1.2.3" }),
    );
    expect(mocks.register_ipc).toHaveBeenCalledOnce();
    const ipc_options = mocks.register_ipc.mock.calls[0]?.[0] as {
      readAppLanguage: () => Promise<unknown>;
    };
    await expect(ipc_options.readAppLanguage()).resolves.toBe("ZH");
  });

  it("宿主打开目录并用主窗口弹出保存对话框，回传选择和取消", async () => {
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    const options = mocks.backend_instances[0] as {
      openDirectory: (path: string) => Promise<void>;
      pickSavePath: (name: string) => Promise<string | null>;
    };
    await options.openDirectory("E:/报告");
    expect(mocks.open_path).toHaveBeenCalledExactlyOnceWith("E:/报告");
    mocks.open_path.mockResolvedValueOnce("access denied");
    await expect(options.openDirectory("E:/报告")).rejects.toMatchObject({
      code: "file.io_failed",
    });
    mocks.show_save_dialog.mockResolvedValueOnce({ canceled: false, filePath: "E:/报告/结果.md" });
    await expect(options.pickSavePath("结果.md")).resolves.toBe("E:/报告/结果.md");
    expect(mocks.show_save_dialog).toHaveBeenCalledWith(
      { kind: "main" },
      expect.objectContaining({ defaultPath: "结果.md" }),
    );
    mocks.show_save_dialog.mockResolvedValueOnce({ canceled: true });
    await expect(options.pickSavePath("结果.md")).resolves.toBeNull();
  });

  it("Backend 完整就绪前不注册 macOS 恢复窗口入口", async () => {
    const start_completion: { resolve: ((ready: BackendRuntimeReady) => void) | null } = {
      resolve: null,
    };
    mocks.backend_start.mockImplementationOnce(
      () =>
        new Promise<BackendRuntimeReady>((resolve) => {
          start_completion.resolve = resolve;
        }),
    );

    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///backend-runtime-worker-entry.js"),
    });
    await vi.waitFor(() => expect(mocks.backend_start).toHaveBeenCalledOnce());
    expect(mocks.app_listeners.has("activate")).toBe(false);

    if (start_completion.resolve === null) throw new Error("缺少 Backend start resolver。");
    start_completion.resolve(mocks.ready);
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    expect(mocks.app_listeners.has("activate")).toBe(true);
  });

  it("再次启动和 Dock 激活共用窗口恢复，退出中忽略唤起", async () => {
    const win = {
      kind: "main",
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      isVisible: () => false,
      show: vi.fn(),
      focus: vi.fn(),
    };
    mocks.create_main_window.mockReturnValueOnce(win);
    run_gui_entry({
      desktopBundleDir: ".",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    mocks.app_listeners.get("second-instance")!();
    mocks.app_listeners.get("activate")!();
    expect(win.restore).toHaveBeenCalledTimes(2);
    expect(win.show).toHaveBeenCalledTimes(2);
    expect(win.focus).toHaveBeenCalledTimes(2);
    mocks.app_listeners.get("before-quit")!({ preventDefault: vi.fn() });
    mocks.app_listeners.get("second-instance")!();
    expect(win.focus).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(0));
  });

  it("before-quit 先阻止原生退出，等待 Backend 停止后再退出", async () => {
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///backend-runtime-worker-entry.js"),
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    const prevent_default = vi.fn();
    const before_quit = mocks.app_listeners.get("before-quit");
    if (before_quit === undefined) throw new Error("缺少 before-quit listener。");

    before_quit({ preventDefault: prevent_default });
    await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(0));

    expect(prevent_default).toHaveBeenCalledOnce();
    expect(mocks.backend_stop).toHaveBeenCalledOnce();
    expect(mocks.backend_stop.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.app_exit.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("更新等待业务收尾，重复退出不能提前结束应用", async () => {
    const stopped = Promise.withResolvers<undefined>();
    mocks.backend_stop.mockReturnValueOnce(stopped.promise);
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
    });
    await vi.waitFor(() => expect(mocks.register_ipc).toHaveBeenCalledOnce());
    const options = mocks.register_ipc.mock.calls[0]?.[0] as DesktopIpcHandlerOptions;
    const updating = options.updateService.launch_berserker({
      latest_version: "1.2.4",
      zip_path: "update.zip",
    });
    await vi.waitFor(() => expect(mocks.backend_stop).toHaveBeenCalledOnce());
    mocks.app_listeners.get("before-quit")?.({ preventDefault: vi.fn() });
    expect(mocks.launch_update).not.toHaveBeenCalled();
    expect(mocks.app_exit).not.toHaveBeenCalled();
    stopped.resolve(undefined);
    await updating;
    expect(mocks.backend_stop).toHaveBeenCalledOnce();
    expect(mocks.dispose_pdf.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.launch_update.mock.invocationCallOrder[0]!,
    );
    expect(mocks.dispose_update.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.dispose_update_http.mock.invocationCallOrder[0]!,
    );
    expect(mocks.dispose_update_http.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.launch_update.mock.invocationCallOrder[0]!,
    );
    expect(mocks.launch_update.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.app_exit.mock.invocationCallOrder[0]!,
    );
    expect(mocks.app_exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it.each(["backend", "pdf", "launch"])(
    "%s 失败会报告并退出，收尾失败不能启动更新器",
    async (stage) => {
      if (stage === "backend")
        mocks.backend_stop.mockRejectedValueOnce(new Error("cleanup failed"));
      if (stage === "pdf") mocks.dispose_pdf.mockRejectedValueOnce(new Error("cleanup failed"));
      if (stage === "launch") mocks.launch_update.mockRejectedValueOnce(new Error("launch failed"));
      run_gui_entry({
        desktopBundleDir: "E:/app/dist-electron",
        backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
      });
      await vi.waitFor(() => expect(mocks.register_ipc).toHaveBeenCalledOnce());
      const options = mocks.register_ipc.mock.calls[0]?.[0] as DesktopIpcHandlerOptions;
      await options.updateService.launch_berserker({
        latest_version: "1.2.4",
        zip_path: "update.zip",
      });
      if (stage !== "launch") expect(mocks.launch_update).not.toHaveBeenCalled();
      expect(mocks.dispose_pdf).toHaveBeenCalledOnce();
      expect(mocks.show_native_error).toHaveBeenCalledWith(
        "LinguaGacha failed to shut down",
        stage === "launch" ? "launch failed" : "cleanup failed",
      );
      expect(mocks.app_exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it("Backend 意外退出时显示原生错误并走故障退出码", async () => {
    mocks.preferred_languages.mockReturnValue(["pt-AO"]);
    run_gui_entry({
      desktopBundleDir: "E:/app/dist-electron",
      backendRuntimeWorkerEntryUrl: new URL("file:///backend-runtime-worker-entry.js"),
    });
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    const on_unexpected_exit = mocks.backend_instances[0]?.["onUnexpectedExit"] as
      | ((error: Error) => void)
      | undefined;
    if (on_unexpected_exit === undefined) throw new Error("缺少 Backend 异常退出处理器。");

    on_unexpected_exit(new Error("worker gone"));
    await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(1));

    expect(mocks.show_native_error).toHaveBeenCalledWith(
      "LinguaGacha backend exited unexpectedly",
      "worker gone",
    );
    if (process.platform === "win32" || process.platform === "darwin")
      expect(mocks.tray_dispose).toHaveBeenCalledOnce();
  });
});
