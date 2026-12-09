import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { promisify } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import { createServer } from "vite";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { build_backend_api_base_url_argument } from "../../shared/backend-api";
import { IPC_CHANNEL_RENDERER_READY, IPC_CHANNEL_WINDOW_CLOSE_REQUEST } from "../gui-ipc-contract";
import type { RendererProcessDiagnosticsRegistry } from "./renderer-process-diagnostics";

const record_host_diagnostic = vi.fn(async () => undefined);

const electron_mock = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  class FakeWebContents extends EventEmitter {
    ipc = new EventEmitter();
    sent_channels: string[] = [];
    toggleDevTools = vi.fn();
    isLoadingMainFrame(): boolean {
      return false;
    }
    send(channel: string): void {
      this.sent_channels.push(channel);
    }
  }
  class FakeBrowserWindow extends EventEmitter {
    static created_windows: FakeBrowserWindow[] = [];
    options: Record<string, unknown>;
    webContents = new FakeWebContents();
    visible = false;
    focused = false;
    destroyed = false;
    load_file_calls: Array<{ file_path: string; options?: { query?: Record<string, string> } }> =
      [];
    setBackgroundColor = vi.fn();
    setTitleBarOverlay = vi.fn();
    flashFrame = vi.fn();

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      FakeBrowserWindow.created_windows.push(this);
    }
    isVisible(): boolean {
      return this.visible;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isMinimized(): boolean {
      return false;
    }
    close(): void {
      const event = { preventDefault: vi.fn() };
      this.emit("close", event);
      if (event.preventDefault.mock.calls.length > 0) return;
      this.destroyed = true;
      this.emit("closed");
    }
    show(): void {
      this.visible = true;
      this.emit("show");
    }
    focus(): void {
      this.focused = true;
    }
    async loadFile(file_path: string, options?: { query?: Record<string, string> }): Promise<void> {
      this.load_file_calls.push({ file_path, ...(options === undefined ? {} : { options }) });
    }
    async loadURL(): Promise<void> {}
  }

  return {
    FakeBrowserWindow,
    append_switch: vi.fn(),
    show_error_box: vi.fn(),
    native_theme: { shouldUseDarkColors: false },
  };
});

vi.mock("electron", () => ({
  app: { commandLine: { appendSwitch: electron_mock.append_switch } },
  BrowserWindow: electron_mock.FakeBrowserWindow,
  dialog: { showErrorBox: electron_mock.show_error_box },
  nativeTheme: electron_mock.native_theme,
}));

const original_renderer_url = process.env["ELECTRON_RENDERER_URL"];

describe("桌面窗口宿主", () => {
  afterEach(() => {
    for (const win of electron_mock.FakeBrowserWindow.created_windows) win.emit("closed");
    if (original_renderer_url === undefined) vi.unstubAllEnvs();
    else vi.stubEnv("ELECTRON_RENDERER_URL", original_renderer_url);
    electron_mock.FakeBrowserWindow.created_windows.length = 0;
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.resetModules();
  });

  it("主窗口启用沙箱隔离并委托关闭确认，首帧信号或超时均只显窗一次", async () => {
    vi.useFakeTimers();
    const desktop_bundle_dir = path.join(process.cwd(), "build", "dist-electron");
    const main_window = await open_main_test_window(desktop_bundle_dir);
    const show = vi.spyOn(main_window, "show");

    expect(main_window.options).toMatchObject({
      webPreferences: {
        preload: path.join(desktop_bundle_dir, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: [
          build_backend_api_base_url_argument("http://127.0.0.1:4567"),
          "--app-version=1.2.3",
          "--app-language=JA",
        ],
      },
    });
    expect(main_window.load_file_calls[0]?.file_path).toBe(
      path.join(desktop_bundle_dir, "..", "dist", "index.html"),
    );

    // 首帧信号先到或超时都只显窗一次。
    main_window.webContents.ipc.emit(IPC_CHANNEL_RENDERER_READY);
    expect(main_window.visible).toBe(false);
    main_window.emit("ready-to-show");
    vi.runAllTimers();
    expect(show).toHaveBeenCalledOnce();

    // 页面加载前直接放行关闭，加载完成后拦截并委托给 renderer。
    const early_close = { preventDefault: vi.fn() };
    main_window.emit("close", early_close);
    expect(early_close.preventDefault).not.toHaveBeenCalled();

    main_window.webContents.emit("did-finish-load");
    const close_event = { preventDefault: vi.fn() };
    main_window.emit("close", close_event);
    expect(close_event.preventDefault).toHaveBeenCalledOnce();
    expect(main_window.webContents.sent_channels).toEqual([IPC_CHANNEL_WINDOW_CLOSE_REQUEST]);
  });

  it("子框架失败只告警，主框架失败或自动重载拒绝时只提示一次并放行关闭", async () => {
    const win = await open_main_test_window();
    win.webContents.emit("did-finish-load");
    win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://asset.test", false);
    expect(record_host_diagnostic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: "warning",
        messageKey: "app.diagnostic.renderer.subframe_load_failed",
      }),
    );
    expect(electron_mock.show_error_box).not.toHaveBeenCalled();

    const load = Promise.withResolvers<void>();
    vi.spyOn(win, "loadFile").mockReturnValueOnce(load.promise);
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///index.html", true);
    win.webContents.emit("did-finish-load");
    load.reject(new Error("ERR_FILE_NOT_FOUND"));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(electron_mock.show_error_box).toHaveBeenCalledOnce();
    win.close();
    expect(win.destroyed).toBe(true);
  });

  it("主窗口崩溃静默重载并按滑动窗口预算熔断，致命退出原因直接停止恢复", async () => {
    vi.useFakeTimers();
    const win = await open_main_test_window();
    const details = { reason: "crashed", exitCode: -1073741819 };

    // 正常退出不重载；崩溃后静默重载不抢占托盘隐藏窗口。
    win.webContents.emit("render-process-gone", {}, { ...details, reason: "clean-exit" });
    expect(win.load_file_calls).toHaveLength(1);

    win.webContents.emit("render-process-gone", {}, details);
    expect(win.load_file_calls).toHaveLength(2);
    expect(win.visible).toBe(false);
    expect(win.focused).toBe(false);

    // 滑动窗口过期恢复预算，窗口内连续崩溃达上限后熔断并弹窗。
    vi.advanceTimersByTime(60_001);
    win.show();
    win.webContents.emit("render-process-gone", {}, details);
    win.webContents.emit("render-process-gone", {}, details);
    expect(electron_mock.show_error_box).not.toHaveBeenCalled();

    win.webContents.emit("render-process-gone", {}, details);
    expect(win.load_file_calls).toHaveLength(4);
    expect(electron_mock.show_error_box).toHaveBeenCalledExactlyOnceWith(
      "LinguaGacha renderer process exited",
      expect.stringContaining("0xC0000005 (-1073741819)"),
    );
    expect(win.focused).toBe(true);
    win.close();
    expect(win.destroyed).toBe(true);

    // launch-failed 直接停止恢复，不触发自动重载。
    electron_mock.show_error_box.mockClear();
    const fatal = await open_main_test_window();
    fatal.webContents.emit("render-process-gone", {}, { reason: "launch-failed", exitCode: 1 });
    expect(fatal.load_file_calls).toHaveLength(1);
    expect(electron_mock.show_error_box).toHaveBeenCalledOnce();
  });
});

async function open_main_test_window(desktopBundleDir = "bundle") {
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  const { create_main_window } = await import("./desktop-window-host");
  create_main_window({
    desktopBundleDir,
    backendApiBaseUrl: "http://127.0.0.1:4567",
    appVersion: "1.2.3",
    language: "JA",
    rendererDiagnostics: {
      registerWindow: () => ({
        buildProcessGoneContext: () => ({}),
        buildUnresponsiveContext: () => ({}),
      }),
      recordRendererDiagnostics: vi.fn(),
    } satisfies RendererProcessDiagnosticsRegistry,
    recordHostDiagnostic: record_host_diagnostic,
    shouldBypassCloseConfirmation: () => false,
    onClosed: vi.fn(),
  });
  return electron_mock.FakeBrowserWindow.created_windows.at(-1)!;
}

// 生产样式通过 WM_NCHITTEST 验证窗口拖动与裁剪边界。
it.skipIf(process.platform !== "win32")(
  "滚动内容不侵占标题栏，控件与浮层保留原生交互区域",
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-drag-"));
    const server = await createServer({
      configFile: false,
      appType: "custom",
      root: process.cwd(),
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [tailwindcss()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, watch: null },
    });
    try {
      server.middlewares.use("/__drag_probe", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(`
        <style>
          .probe-scroll { margin-left:250px; height:400px; overflow:auto }
          .probe-spacer { height:150px }
          .probe-tail { height:1500px }
          #scroll-control { display:block; width:100%; height:32px }
          #floating { position:fixed; width:200px; height:30px }
        </style>
        <header class="shell-topbar"><div></div><div class="topbar__content">
          <span class="topbar__brand">App</span>
        </div><div></div></header>
        <section class="probe-scroll"><div class="probe-spacer"></div>
          <button id="scroll-control">Content</button>
          <div class="probe-tail"></div>
        </section>
        <script type="module">
          import '/src/frontend/index.css';
          import '/src/frontend/app/shell/app-titlebar.css';
          import '/src/frontend/app/feedback/desktop-toaster.css';
          import { APP_MENU_POSITIONER_CLASS_NAME } from '/src/frontend/widgets/app-menu.ts';
          window.menuClass = APP_MENU_POSITIONER_CLASS_NAME;
        </script>
      `);
      });
      await server.listen();
      const url = `${server.resolvedUrls!.local[0]}__drag_probe`;
      // 将 CSS 采样点换算到物理屏幕坐标，查询本测试窗口的原生命中。
      await fs.writeFile(
        path.join(directory, "hit.ps1"),
        String.raw`
param([long]$WindowHandle, [double]$Scale, [string]$Points)
Add-Type @"
using System;
using System.Runtime.InteropServices;
// Win32 消息绑定与坐标转换共用同一物理像素坐标系。
public class WindowHit {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr w,IntPtr l);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window,ref POINT point);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
}
"@
[WindowHit]::SetThreadDpiAwarenessContext([IntPtr](-4)) | Out-Null
$window = [IntPtr]$WindowHandle
$results = foreach ($sample in ($Points | ConvertFrom-Json)) {
  $point = New-Object WindowHit+POINT
  $point.X = [int]($sample.x * $Scale)
  $point.Y = [int]($sample.y * $Scale)
  [WindowHit]::ClientToScreen($window, [ref]$point) | Out-Null
  $position = ($point.Y -shl 16) -bor ($point.X -band 65535)
  [WindowHit]::SendMessage($window, 0x84, [IntPtr]::Zero, [IntPtr]$position).ToInt64()
}
ConvertTo-Json -Compress -InputObject @($results)
`,
      );
      await fs.writeFile(
        path.join(directory, "main.cjs"),
        `
      const { app, BrowserWindow } = require('electron');
      const { execFile } = require('node:child_process');
      const { promisify } = require('node:util');
      const path = require('node:path');
      const assert = require('node:assert/strict');
      app.setPath('userData', path.join(__dirname, 'profile'));
      app.commandLine.appendSwitch('force-device-scale-factor', '1.25');
      const HTCLIENT = 1, HTCAPTION = 2;
      // 有界重试让 Electron 的区域更新消息先完成。
      const pause = () => new Promise(resolve => setTimeout(resolve, 50));
      (async () => {
        await app.whenReady();
        const win = new BrowserWindow({
          show:false, width:1000, height:650, titleBarStyle:'hidden',
          titleBarOverlay:{height:40,color:'#eeeeee',symbolColor:'#000000'},
          webPreferences:{backgroundThrottling:false}
        });
        // 布局观测与交互只发生在独立测试窗口。
        const evaluate = code => win.webContents.executeJavaScript(code);
        await win.loadURL(${JSON.stringify(url)});
        const scale = await evaluate('devicePixelRatio');
        const handle = win.getNativeWindowHandle().readBigUInt64LE().toString();
        // 采样点跟随实际布局，按钮尺寸与标题栏高度可以自由调整。
        const points = await evaluate(\`(() => {
          const bar = document.querySelector('.shell-topbar').getBoundingClientRect();
          const content = document.querySelector('.probe-scroll').getBoundingClientRect();
          const y = bar.y + bar.height / 2;
          return window.probePoints = [
            {x:bar.x + content.left / 4, y},
            {x:bar.x + content.left / 2, y},
            {x:content.x + content.width / 2, y}
          ];
        })()\`);
        // 同时核对标题栏左侧与滚动内容上方的原生命中区域。
        async function check(label, expected) {
          // 原生区域通过异步消息更新，等待有界的最终命中结果。
          const deadline = Date.now() + 5000;
          let actual;
          do {
            const result = await promisify(execFile)('pwsh', [
              '-NoProfile','-File',path.join(__dirname,'hit.ps1'),handle,String(scale),JSON.stringify(points)
            ], {windowsHide:true, timeout:10000});
            actual = JSON.parse(result.stdout);
            if (JSON.stringify(actual) === JSON.stringify(expected)) return;
            await pause();
          } while (Date.now() < deadline);
          assert.deepEqual(actual, expected, label);
        }
        const normal = [HTCAPTION, HTCAPTION, HTCAPTION];
        await check('initial titlebar', normal);
        // 将普通按钮完整滚出视口，并让其未裁剪矩形覆盖标题栏采样点。
        await evaluate(\`(() => {
          const scroll = document.querySelector('.probe-scroll');
          const button = document.getElementById('scroll-control').getBoundingClientRect();
          const bar = document.querySelector('.shell-topbar').getBoundingClientRect();
          scroll.scrollTop += button.top - bar.top - (bar.height - button.height) / 2;
        })()\`);
        assert.equal(await evaluate('document.getElementById("scroll-control").getBoundingClientRect().bottom <= document.querySelector(".probe-scroll").getBoundingClientRect().top'), true);
        await check('clipped scrolling button', normal);
        await evaluate(\`
          const floating = document.createElement('div');
          floating.id = 'floating';
          floating.className = window.menuClass;
          document.body.append(floating);
          floating.style.left = (window.probePoints[2].x - floating.offsetWidth / 2) + 'px';
          floating.style.top = (window.probePoints[2].y - floating.offsetHeight / 2) + 'px';
        \`);
        await check('menu over titlebar', [HTCAPTION, HTCAPTION, HTCLIENT]);
        await evaluate('document.getElementById("floating").remove()');
        await check('menu closed', normal);
        await evaluate('const backdrop=document.createElement("div"); backdrop.className="cn-progress-toast-modal-layer"; document.body.append(backdrop)');
        await check('blocking backdrop', [HTCLIENT, HTCLIENT, HTCLIENT]);
        await evaluate('document.querySelector(".cn-progress-toast-modal-layer").remove()');
        await check('backdrop closed', normal);
        win.destroy();
        console.log('DRAG_REGIONS_OK');
        app.quit();
      })().catch(error => { console.error(error); app.exit(1); });
    `,
      );
      const electron = createRequire(import.meta.url)("electron") as string;
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "" };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = await promisify(execFile)(electron, [path.join(directory, "main.cjs")], {
        windowsHide: true,
        timeout: 60_000,
        env,
      });
      expect(result.stdout).toContain("DRAG_REGIONS_OK");
    } finally {
      await server.close();
      // 目录仅由本测试创建，退出 Electron 后回收其独立配置与探针。
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
  90_000,
);
