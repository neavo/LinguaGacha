import type { AppLanguage } from "../../domain/app-language";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  IPC_CHANNEL_OPEN_EXTERNAL_URL,
  IPC_CHANNEL_REVEAL_PATH,
  IPC_CHANNEL_OPEN_LOG_WINDOW,
  IPC_CHANNEL_PICK_PATH,
  IPC_CHANNEL_QUIT_APP,
  IPC_CHANNEL_APP_LOCALE,
  IPC_CHANNEL_MINIMIZE_TO_TRAY,
  IPC_CHANNEL_REQUEST_USER_ATTENTION,
  IPC_CHANNEL_RENDERER_DIAGNOSTICS,
  IPC_CHANNEL_TITLE_BAR_THEME,
  IPC_CHANNEL_UPDATE_CHECK_RELEASE,
  IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
  IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
  IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER,
} from "../gui-ipc-contract";

// electron mock 是测试级共享夹具，集中保存跨用例复用的 mock 状态。
const electron_mock = vi.hoisted(() => {
  type IpcEvent = { sender: unknown };
  type IpcListener = (event: IpcEvent, ...args: unknown[]) => unknown;
  type IpcInvokeHandler = (event: IpcEvent, ...args: unknown[]) => Promise<unknown> | unknown;

  const send_handlers = new Map<string, IpcListener>();
  const invoke_handlers = new Map<string, IpcInvokeHandler>();

  return {
    send_handlers,
    invoke_handlers,
    app_quit: vi.fn(),
    browser_window_from_web_contents: vi.fn(),
    show_open_dialog: vi.fn(),
    show_save_dialog: vi.fn(),
    open_external: vi.fn(),
    show_item_in_folder: vi.fn(),
    reset: () => {
      send_handlers.clear();
      invoke_handlers.clear();
    },
  };
});

// window handler mock 是测试级共享夹具，集中保存跨用例复用的 mock 状态。
const window_handler_mock = vi.hoisted(() => {
  return {
    sync_title_bar_overlay: vi.fn(),
  };
});

vi.mock("electron", () => {
  return {
    app: {
      quit: electron_mock.app_quit,
    },
    BrowserWindow: {
      fromWebContents: electron_mock.browser_window_from_web_contents,
    },
    dialog: {
      showOpenDialog: electron_mock.show_open_dialog,
      showSaveDialog: electron_mock.show_save_dialog,
    },
    ipcMain: {
      on: (channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void) => {
        electron_mock.send_handlers.set(channel, listener);
      },
      handle: (
        channel: string,
        handler: (event: { sender: unknown }, ...args: unknown[]) => Promise<unknown> | unknown,
      ) => {
        electron_mock.invoke_handlers.set(channel, handler);
      },
    },
    shell: {
      openExternal: electron_mock.open_external,
      showItemInFolder: electron_mock.show_item_in_folder,
    },
  };
});

vi.mock("./desktop-window-host", () => {
  return window_handler_mock;
});

describe("桌面 IPC 宿主", () => {
  afterEach(() => {
    electron_mock.reset();
    vi.resetModules();
  });

  it("只在文件存在时请求系统文件管理器选中该路径", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "lg-native-reveal-"));
    try {
      const project = path.join(directory, "翻译 工程.lg");
      writeFileSync(project, "");
      await register_handlers({});
      electron_mock.show_item_in_folder.mockClear();
      await expect(
        invoke(IPC_CHANNEL_REVEAL_PATH, path.join(directory, "missing.lg")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(electron_mock.show_item_in_folder).not.toHaveBeenCalled();
      await invoke(IPC_CHANNEL_REVEAL_PATH, project);
      expect(electron_mock.show_item_in_folder).toHaveBeenCalledExactlyOnceWith(project);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("标题栏主题、退出和日志窗口 IPC 会执行对应宿主能力", async () => {
    const main_window = { id: "main-window" };
    const renderer_contents = { id: "renderer-contents" };
    const log_window_host = { toggle: vi.fn() };
    electron_mock.browser_window_from_web_contents.mockReturnValue(main_window);
    await register_handlers({
      mainWindow: main_window,
      logWindowHost: log_window_host,
    });

    emit_send(IPC_CHANNEL_TITLE_BAR_THEME, { sender: renderer_contents }, "dark");
    await invoke(IPC_CHANNEL_QUIT_APP);
    await invoke(IPC_CHANNEL_OPEN_LOG_WINDOW);

    expect(window_handler_mock.sync_title_bar_overlay).toHaveBeenCalledWith(main_window, "dark");
    expect(electron_mock.app_quit).toHaveBeenCalledTimes(1);
    expect(log_window_host.toggle).toHaveBeenCalledTimes(1);
  });

  it("主窗口隐藏到托盘后发送静音通知并允许提示音", async () => {
    const sender = { send: vi.fn() };
    const win = { webContents: sender, isDestroyed: () => false, flashFrame: vi.fn() };
    const tray = { hide: vi.fn(), notify: vi.fn(), isHidden: () => true, setLocale: vi.fn() };
    await register_handlers({ mainWindow: win, trayHost: tray });
    electron_mock.browser_window_from_web_contents.mockReturnValue(win);
    await invoke(IPC_CHANNEL_MINIMIZE_TO_TRAY, sender);
    expect(tray.hide).toHaveBeenCalledWith(win);
    emit_send(IPC_CHANNEL_APP_LOCALE, { sender }, "en-US");
    expect(tray.setLocale).toHaveBeenCalledWith("en-US");
    const notification = { title: "Title", body: "Body" };
    expect(await invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification, sender)).toBe(true);
    expect(tray.notify).toHaveBeenCalledWith(notification);
    expect(win.flashFrame).not.toHaveBeenCalled();
  });

  it.each([
    { state: "最小化到任务栏", flash: true, notify: true, sound: true },
    { state: "展开且失焦", flash: true, notify: false, sound: true },
    { state: "已聚焦", flash: false, notify: false, sound: false },
  ])("窗口 $state 时按状态提醒", async ({ state, flash, notify, sound }) => {
    const sender = { send: vi.fn() };
    const win = {
      isDestroyed: () => false,
      isFocused: () => state === "已聚焦",
      isMinimized: () => state === "最小化到任务栏",
      flashFrame: vi.fn(),
    };
    const tray = { hide: vi.fn(), notify: vi.fn(), isHidden: () => false, setLocale: vi.fn() };
    await register_handlers({ trayHost: tray });
    electron_mock.browser_window_from_web_contents.mockReturnValue(win);

    const notification = { title: "Title", body: "Body" };
    expect(await invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification, sender)).toBe(sound);
    expect(electron_mock.browser_window_from_web_contents).toHaveBeenCalledWith(sender);
    expect(win.flashFrame.mock.calls).toEqual(flash ? [[true]] : []);
    expect(tray.notify.mock.calls).toEqual(notify ? [[notification]] : []);
  });

  it("窗口已销毁或 IPC sender 无归属窗口时返回 false 且不闪烁", async () => {
    const destroyed_window = {
      isDestroyed: vi.fn(() => true),
      isFocused: vi.fn(() => false),
      flashFrame: vi.fn(),
    };
    await register_handlers();

    electron_mock.browser_window_from_web_contents.mockReturnValueOnce(null);
    await expect(
      invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, { id: "orphan", send: vi.fn() }),
    ).resolves.toBe(false);
    electron_mock.browser_window_from_web_contents.mockReturnValueOnce(destroyed_window);
    await expect(
      invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, { id: "destroyed", send: vi.fn() }),
    ).resolves.toBe(false);

    expect(destroyed_window.flashFrame).not.toHaveBeenCalled();
  });

  it("更新下载 IPC 通过更新服务执行并向当前 renderer 推送进度", async () => {
    const sender = { send: vi.fn() };
    const check_update = vi.fn(async () => ({
      latest_version: "1.2.4",
      release_notes: "notes",
      release_url: "release",
    }));
    const download_release = vi.fn(async (_request, report_progress) => {
      report_progress({
        request_id: "download-1",
        progress_percent: 42.5,
        downloaded_bytes: 425,
        total_bytes: 1000,
      });
      return {
        status: "downloaded",
        latest_version: "1.2.4",
        release_url: "release",
        zip_path: "zip",
      };
    });
    await register_handlers({
      updateService: {
        check_update,
        download_release,
      },
    });

    await expect(invoke(IPC_CHANNEL_UPDATE_CHECK_RELEASE)).resolves.toEqual({
      latest_version: "1.2.4",
      release_notes: "notes",
      release_url: "release",
    });
    expect(check_update).toHaveBeenCalledOnce();

    await expect(
      invoke(
        IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
        {
          request_id: "download-1",
          latest_version: "1.2.4",
        },
        sender,
      ),
    ).resolves.toEqual({
      status: "downloaded",
      latest_version: "1.2.4",
      release_url: "release",
      zip_path: "zip",
    });

    expect(download_release).toHaveBeenCalledWith(
      {
        request_id: "download-1",
        latest_version: "1.2.4",
      },
      expect.any(Function),
    );
    expect(sender.send).toHaveBeenCalledWith(IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS, {
      request_id: "download-1",
      progress_percent: 42.5,
      downloaded_bytes: 425,
      total_bytes: 1000,
    });
  });

  it("更新请求交给 GUI 组合根编排", async () => {
    const launch_berserker = vi.fn(async () => ({ status: "launched" as const }));
    await register_handlers({
      updateService: {
        launch_berserker,
      },
    });

    await expect(
      invoke(IPC_CHANNEL_UPDATE_LAUNCH_BERSERKER, {
        latest_version: "1.2.4",
        zip_path: "zip",
      }),
    ).resolves.toEqual({ status: "launched" });

    expect(launch_berserker).toHaveBeenCalledWith({
      latest_version: "1.2.4",
      zip_path: "zip",
    });
  });

  it("renderer 诊断 IPC 会按发送方交给诊断注册器", async () => {
    const renderer_contents = { id: "renderer-contents" };
    const record_renderer_diagnostics = vi.fn();
    const payload = {
      route: "workbench",
      event: {
        topic: "batch_task.snapshot_changed",
      },
    };
    await register_handlers({
      recordRendererDiagnostics: record_renderer_diagnostics,
    });

    emit_send(IPC_CHANNEL_RENDERER_DIAGNOSTICS, { sender: renderer_contents }, payload);

    expect(record_renderer_diagnostics).toHaveBeenCalledWith(renderer_contents, payload);
  });

  it("外链 IPC 不判断协议并直接交给系统外部处理程序", async () => {
    await register_handlers();

    await invoke(IPC_CHANNEL_OPEN_EXTERNAL_URL, "file:///C:/secret.txt");

    expect(electron_mock.open_external).toHaveBeenCalledWith("file:///C:/secret.txt");
  });

  it("工程选择优先使用有效固定目录，空值、缺失和文件路径回退到最近目录", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "project-picker-"));
    const file = path.join(directory, "demo.lg");
    writeFileSync(file, "");
    try {
      await register_handlers();
      electron_mock.show_open_dialog.mockResolvedValue({ canceled: true, filePaths: [] });
      for (const default_path of [directory, "", path.join(directory, "missing"), file]) {
        await invoke(IPC_CHANNEL_PICK_PATH, {
          kind: "project-file",
          default_path,
          default_directory: "D:/recent",
        });
        expect(electron_mock.show_open_dialog).toHaveBeenLastCalledWith(
          expect.objectContaining({
            defaultPath: default_path === directory ? directory : "D:/recent",
          }),
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("打开路径类 IPC 返回路径快照并传递对应原生选择限制", async () => {
    const main_window = { id: "main-window" };
    const read_app_language = vi.fn(async (): Promise<AppLanguage> => "ZH");
    await register_handlers({ mainWindow: main_window, readAppLanguage: read_app_language });
    electron_mock.show_open_dialog
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:/project/demo.lg"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:/project/new.txt"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:/fixed"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:/glossary.xlsx"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["C:/prompt.txt"] });

    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, { kind: "project-file", default_directory: null }),
    ).resolves.toEqual({
      canceled: false,
      paths: ["C:/project/demo.lg"],
    });
    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, { kind: "source-files", default_directory: "D:/recent" }),
    ).resolves.toEqual({
      canceled: false,
      paths: ["C:/project/new.txt"],
    });
    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, {
        kind: "directory",
        default_path: "C:/fixed",
        default_directory: "D:/recent",
      }),
    ).resolves.toEqual({
      canceled: false,
      paths: ["C:/fixed"],
    });
    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, { kind: "glossary-import", default_directory: null }),
    ).resolves.toEqual({
      canceled: false,
      paths: ["C:/glossary.xlsx"],
    });
    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, { kind: "prompt-import", default_directory: null }),
    ).resolves.toEqual({
      canceled: false,
      paths: ["C:/prompt.txt"],
    });

    expect(electron_mock.show_open_dialog).toHaveBeenNthCalledWith(1, main_window, {
      properties: ["openFile"],
      filters: [{ name: expect.stringContaining("(*.lg)"), extensions: ["lg"] }],
    });
    expect(electron_mock.show_open_dialog).toHaveBeenNthCalledWith(2, main_window, {
      defaultPath: "D:/recent",
      properties: ["openFile", "multiSelections"],
    });
    expect(electron_mock.show_open_dialog).toHaveBeenNthCalledWith(3, main_window, {
      defaultPath: "C:/fixed",
      properties: ["openDirectory", "createDirectory"],
    });
    expect(electron_mock.show_open_dialog).toHaveBeenNthCalledWith(4, main_window, {
      properties: ["openFile"],
      filters: [
        { name: expect.any(String), extensions: ["json", "xlsx"] },
        { name: expect.any(String), extensions: ["json"] },
        { name: expect.any(String), extensions: ["xlsx"] },
      ],
    });
    expect(electron_mock.show_open_dialog).toHaveBeenNthCalledWith(5, main_window, {
      properties: ["openFile"],
      filters: [{ name: expect.any(String), extensions: ["txt"] }],
    });
    expect(read_app_language).toHaveBeenCalledTimes(3);
  });

  it("修改游戏字体时，字体与启动程序选择文件，游戏路径选择目录", async () => {
    await register_handlers();
    electron_mock.show_open_dialog.mockResolvedValue({
      canceled: false,
      filePaths: ["C:/game"],
    });
    for (const [kind, properties] of [
      ["game-font-file", ["openFile"]],
      ["game-executable", ["openFile"]],
      ["source-directory", ["openDirectory"]],
    ] as const) {
      await expect(
        invoke(IPC_CHANNEL_PICK_PATH, { kind, default_directory: null }),
      ).resolves.toEqual({ canceled: false, paths: ["C:/game"] });
      expect(electron_mock.show_open_dialog.mock.lastCall?.at(-1)).toEqual(
        expect.objectContaining({ properties }),
      );
    }
  });

  it("保存用途路由到对应文件格式", async () => {
    await register_handlers();
    electron_mock.show_save_dialog.mockResolvedValue({ canceled: false, filePath: "C:/saved" });
    for (const [kind, extensions] of [
      ["project-save", ["lg"]],
      ["glossary-export", ["json", "xlsx"]],
      ["prompt-export", ["txt"]],
    ]) {
      await expect(
        invoke(IPC_CHANNEL_PICK_PATH, { kind, default_name: "saved", default_directory: null }),
      ).resolves.toEqual({ canceled: false, paths: ["C:/saved"] });
      expect(electron_mock.show_save_dialog).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.arrayContaining([expect.objectContaining({ extensions })]),
        }),
      );
    }
  });

  it("没有主窗口时仍能打开原生选择器并归一取消结果", async () => {
    await register_handlers({ mainWindow: null });
    electron_mock.show_open_dialog.mockResolvedValueOnce({ canceled: false, filePaths: [] });

    await expect(
      invoke(IPC_CHANNEL_PICK_PATH, {
        kind: "source-directory",
        default_directory: null,
      }),
    ).resolves.toEqual({
      canceled: true,
      paths: [],
    });
    expect(electron_mock.show_open_dialog).toHaveBeenCalledWith({
      properties: ["openDirectory"],
    });
  });

  it("同一保存用途的过滤器文案跟随调用时的应用语言", async () => {
    let app_language: AppLanguage = "EN";
    await register_handlers({ readAppLanguage: async () => app_language });
    electron_mock.show_save_dialog.mockResolvedValue({ canceled: true });
    const request = {
      kind: "glossary-export",
      default_name: "glossary.xlsx",
      default_directory: null,
    };
    await invoke(IPC_CHANNEL_PICK_PATH, request);
    app_language = "ZH";
    await invoke(IPC_CHANNEL_PICK_PATH, request);
    const [english, chinese] = electron_mock.show_save_dialog.mock.calls.map(([options]) =>
      (options as Electron.SaveDialogOptions).filters?.map((filter) => filter.name),
    );
    expect(chinese).not.toEqual(english);
  });
});

/** 收口真实 IPC 注册和调用，断言只关注宿主行为。 */
async function register_handlers(
  options: {
    trayHost?: import("./desktop-ipc-host").DesktopIpcHandlerOptions["trayHost"];
    mainWindow?: unknown | null;
    logWindowHost?: { toggle: () => void } | null;
    recordRendererDiagnostics?: (sender: unknown, payload: unknown) => void;
    readAppLanguage?: () => Promise<AppLanguage>;
    updateService?: {
      check_update?: () => Promise<unknown>;
      download_release?: (
        request: unknown,
        report_progress: (progress: unknown) => void,
      ) => Promise<unknown>;
      launch_berserker?: (request: unknown) => Promise<unknown>;
    };
  } = {},
): Promise<void> {
  const { register_desktop_ipc_handlers } = await import("./desktop-ipc-host");
  register_desktop_ipc_handlers({
    trayHost: options.trayHost ?? null,
    getMainWindow: () => (options.mainWindow ?? null) as never,
    getLogWindowHost: () => (options.logWindowHost ?? null) as never,
    recordRendererDiagnostics: (options.recordRendererDiagnostics ?? vi.fn()) as never,
    readAppLanguage: options.readAppLanguage ?? (async () => "ZH"),
    updateService: {
      check_update: options.updateService?.check_update ?? vi.fn(async () => null),
      download_release:
        options.updateService?.download_release ?? vi.fn(async () => ({ status: "downloaded" })),
      launch_berserker:
        options.updateService?.launch_berserker ?? vi.fn(async () => ({ status: "launched" })),
    } as never,
  });
}

/** 向已注册的单向 IPC 通道发送测试消息。 */
function emit_send(channel: string, event: { sender: unknown }, ...args: unknown[]): void {
  const listener = electron_mock.send_handlers.get(channel);
  if (listener === undefined) {
    throw new Error(`缺少 send 型 IPC 处理器：${channel}`);
  }
  listener(event, ...args);
}

/**
 * 模拟 IPC 通信行为。
 */
async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = electron_mock.invoke_handlers.get(channel);
  if (handler === undefined) {
    throw new Error(`缺少 invoke 型 IPC 处理器：${channel}`);
  }
  const maybe_sender = args.at(-1);
  const sender =
    maybe_sender !== null && typeof maybe_sender === "object" && "send" in maybe_sender
      ? args.pop()
      : { id: "renderer", send: vi.fn() };
  return await handler({ sender }, ...args);
}
