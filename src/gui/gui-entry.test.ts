import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BackendRuntimeReady } from "../shared/backend-runtime";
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
  const launch_update = vi.fn(async () => undefined);
  const dispose_pdf = vi.fn(async () => undefined);
  const dispose_update = vi.fn(async () => undefined);
  const dispose_update_http = vi.fn(async () => undefined);

  class BackendRuntimeClient {
    constructor(readonly options: Record<string, unknown>) {
      backend_instances.push(options);
    }
    start = backend_start;
    stop = backend_stop;
    readAppLanguage = vi.fn(async () => "ZH");
    recordHostDiagnostic = vi.fn(async () => undefined);
  }
  class ProxyHttpClient {
    fetch = vi.fn(async () => new Response());
    dispose = dispose_update_http;
  }
  class DesktopUpdateService {
    cleanup_berserker_version_dirs = vi.fn(async () => undefined);
    check_update = vi.fn();
    dispose = dispose_update;
    prepare_berserker = vi.fn(async () => launch_update);
    download_release = vi.fn();
  }

  return {
    lock: vi.fn(() => true),
    tray_dispose: vi.fn(),
    app_listeners,
    backend_instances,
    ready,
    backend_start,
    backend_stop,
    BackendRuntimeClient,
    DesktopUpdateService,
    ProxyHttpClient,
    launch_update,
    dispose_pdf,
    dispose_update,
    dispose_update_http,
    app_exit: vi.fn(),
    configure_proxy: vi.fn(async (): Promise<void> => undefined),
    create_main_window: vi.fn(() => ({ kind: "main" })),
    register_ipc: vi.fn(),
    show_native_error: vi.fn(),
  };
});

vi.mock("electron", () => ({
  app: {
    requestSingleInstanceLock: mocks.lock,
    focus: vi.fn(),
    isPackaged: false,
    getPath: vi.fn(() => ""),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      mocks.app_listeners.set(event, listener);
    },
    whenReady: () => Promise.resolve(),
    getPreferredSystemLanguages: () => ["ja-JP"],
    exit: mocks.app_exit,
    quit: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  crashReporter: { start: vi.fn() },
  session: { defaultSession: { fetch: vi.fn(), resolveProxy: vi.fn(async () => "DIRECT") } },
  shell: { openPath: vi.fn(async () => "") },
  dialog: { showSaveDialog: vi.fn() },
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
vi.mock("./shell/desktop-ipc-host", () => ({ register_desktop_ipc_handlers: mocks.register_ipc }));
vi.mock("./shell/desktop-tray-host", () => ({
  DesktopTrayHost: class {
    dispose = mocks.tray_dispose;
  },
}));
vi.mock("./shell/desktop-window-host", () => ({
  resolve_window_icon_path: () => "icon.png",
  configure_renderer_public_path: vi.fn(),
  configure_development_remote_debugging: vi.fn(),
  create_main_window: mocks.create_main_window,
  create_log_window_host: () => ({ close: vi.fn() }),
}));
vi.mock("./shell/main-fatal-error-handler", () => ({ install_main_fatal_error_handler: vi.fn() }));
vi.mock("./shell/native-error-dialog", () => ({
  try_show_native_error_dialog: mocks.show_native_error,
}));
vi.mock("./shell/renderer-process-diagnostics", () => ({
  create_renderer_process_diagnostics_registry: () => ({ recordRendererDiagnostics: vi.fn() }),
}));

const ENTRY = {
  desktopBundleDir: "E:/app/dist-electron",
  backendRuntimeWorkerEntryUrl: new URL("file:///worker.js"),
};

describe("run_gui_entry", () => {
  beforeEach(() => {
    mocks.app_listeners.clear();
    mocks.backend_instances.length = 0;
    vi.clearAllMocks();
    mocks.backend_start.mockResolvedValue(mocks.ready);
    mocks.backend_stop.mockResolvedValue(undefined);
    mocks.dispose_pdf.mockResolvedValue(undefined);
    mocks.dispose_update.mockResolvedValue(undefined);
    mocks.dispose_update_http.mockResolvedValue(undefined);
    mocks.configure_proxy.mockReset().mockResolvedValue(undefined);
  });

  it("单实例锁失败立即退出；代理配置失败阻止 Backend 启动并清理退出", async () => {
    mocks.lock.mockReturnValueOnce(false);
    run_gui_entry(ENTRY);
    expect(mocks.app_exit).toHaveBeenCalledWith(0);
    expect(mocks.backend_instances).toHaveLength(0);

    mocks.configure_proxy.mockRejectedValueOnce(new Error("LG_PROXY invalid"));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      run_gui_entry(ENTRY);
      await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(1));
      expect(mocks.backend_start).not.toHaveBeenCalled();
      expect(mocks.create_main_window).not.toHaveBeenCalled();
      expect(mocks.show_native_error).toHaveBeenCalledWith(
        "LinguaGacha failed to start",
        "LG_PROXY invalid",
      );
      expect(mocks.dispose_pdf).toHaveBeenCalledOnce();
    } finally {
      stderr.mockRestore();
    }
  });

  it("更新收尾等待 Backend 与宿主释放完成后再启动更新器，期间重复退出不能提前终止", async () => {
    const stopped = Promise.withResolvers<undefined>();
    mocks.backend_stop.mockReturnValueOnce(stopped.promise);
    run_gui_entry(ENTRY);
    await vi.waitFor(() => expect(mocks.register_ipc).toHaveBeenCalledOnce());

    const options = mocks.register_ipc.mock.calls[0]?.[0] as DesktopIpcHandlerOptions;
    const updating = options.updateService.launch_berserker({
      latest_version: "1.2.4",
      zip_path: "update.zip",
    });
    await vi.waitFor(() => expect(mocks.backend_stop).toHaveBeenCalledOnce());

    const prevent_default = vi.fn();
    mocks.app_listeners.get("before-quit")?.({ preventDefault: prevent_default });
    expect(prevent_default).toHaveBeenCalledOnce();
    expect(mocks.launch_update).not.toHaveBeenCalled();
    expect(mocks.app_exit).not.toHaveBeenCalled();

    stopped.resolve(undefined);
    await updating;
    expect(mocks.backend_stop).toHaveBeenCalledOnce();
    expect(mocks.dispose_pdf.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.launch_update.mock.invocationCallOrder[0]!,
    );
    expect(mocks.dispose_update_http.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.launch_update.mock.invocationCallOrder[0]!,
    );
    expect(mocks.launch_update.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.app_exit.mock.invocationCallOrder[0]!,
    );
    expect(mocks.app_exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it.each(["backend", "pdf", "launch"] as const)(
    "更新收尾 %s 失败时报错退出，收尾阶段失败不得启动更新器",
    async (stage) => {
      if (stage === "backend")
        mocks.backend_stop.mockRejectedValueOnce(new Error("cleanup failed"));
      if (stage === "pdf") mocks.dispose_pdf.mockRejectedValueOnce(new Error("cleanup failed"));
      if (stage === "launch") mocks.launch_update.mockRejectedValueOnce(new Error("launch failed"));
      run_gui_entry(ENTRY);
      await vi.waitFor(() => expect(mocks.register_ipc).toHaveBeenCalledOnce());

      const options = mocks.register_ipc.mock.calls[0]?.[0] as DesktopIpcHandlerOptions;
      await options.updateService.launch_berserker({
        latest_version: "1.2.4",
        zip_path: "update.zip",
      });
      if (stage !== "launch") expect(mocks.launch_update).not.toHaveBeenCalled();
      expect(mocks.show_native_error).toHaveBeenCalledWith(
        "LinguaGacha failed to shut down",
        stage === "launch" ? "launch failed" : "cleanup failed",
      );
      expect(mocks.app_exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it("Backend 意外退出时弹出原生错误、清理托盘并以故障码退出", async () => {
    run_gui_entry(ENTRY);
    await vi.waitFor(() => expect(mocks.create_main_window).toHaveBeenCalledOnce());
    const on_unexpected_exit = mocks.backend_instances[0]?.["onUnexpectedExit"] as (
      error: Error,
    ) => void;

    on_unexpected_exit(new Error("worker gone"));
    await vi.waitFor(() => expect(mocks.app_exit).toHaveBeenCalledWith(1));
    expect(mocks.show_native_error).toHaveBeenCalledWith(
      "LinguaGacha backend exited unexpectedly",
      "worker gone",
    );
    if (process.platform === "win32" || process.platform === "darwin") {
      expect(mocks.tray_dispose).toHaveBeenCalledOnce();
    }
  });
});
