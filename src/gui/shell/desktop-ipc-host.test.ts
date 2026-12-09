import type { AppLanguage } from "../../domain/app-language";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  IPC_CHANNEL_PICK_PATH,
  IPC_CHANNEL_REQUEST_USER_ATTENTION,
  IPC_CHANNEL_REVEAL_PATH,
  IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
  IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
} from "../gui-ipc-contract";

const electron_mock = vi.hoisted(() => {
  type Handler = (event: { sender: unknown }, ...args: unknown[]) => unknown;
  const invoke_handlers = new Map<string, Handler>();
  return {
    invoke_handlers,
    browser_window_from_web_contents: vi.fn(),
    show_open_dialog: vi.fn(),
    show_save_dialog: vi.fn(),
    show_item_in_folder: vi.fn(),
    reset: () => invoke_handlers.clear(),
  };
});

vi.mock("electron", () => ({
  app: { quit: vi.fn() },
  BrowserWindow: { fromWebContents: electron_mock.browser_window_from_web_contents },
  dialog: {
    showOpenDialog: electron_mock.show_open_dialog,
    showSaveDialog: electron_mock.show_save_dialog,
  },
  ipcMain: {
    on: vi.fn(),
    handle: (
      channel: string,
      handler: (event: { sender: unknown }, ...args: unknown[]) => unknown,
    ) => {
      electron_mock.invoke_handlers.set(channel, handler);
    },
  },
  shell: { openExternal: vi.fn(), showItemInFolder: electron_mock.show_item_in_folder },
}));
vi.mock("./desktop-window-host", () => ({ sync_title_bar_overlay: vi.fn() }));

describe("桌面 IPC 宿主", () => {
  afterEach(() => {
    electron_mock.reset();
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("reveal-path 只在目标文件存在时调用文件管理器", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "lg-native-reveal-"));
    try {
      const project = path.join(directory, "翻译 工程.lg");
      writeFileSync(project, "");
      await register_handlers();
      await expect(
        invoke(IPC_CHANNEL_REVEAL_PATH, path.join(directory, "missing.lg")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(electron_mock.show_item_in_folder).not.toHaveBeenCalled();
      await invoke(IPC_CHANNEL_REVEAL_PATH, project);
      expect(electron_mock.show_item_in_folder).toHaveBeenCalledExactlyOnceWith(project);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      state: "托盘隐藏",
      hidden: true,
      focused: false,
      minimized: false,
      flash: false,
      notify: true,
      sound: true,
    },
    {
      state: "最小化到任务栏",
      hidden: false,
      focused: false,
      minimized: true,
      flash: true,
      notify: true,
      sound: true,
    },
    {
      state: "展开且失焦",
      hidden: false,
      focused: false,
      minimized: false,
      flash: true,
      notify: false,
      sound: true,
    },
    {
      state: "已聚焦",
      hidden: false,
      focused: true,
      minimized: false,
      flash: false,
      notify: false,
      sound: false,
    },
  ])(
    "窗口 $state 时按状态组合闪烁、通知和提示音",
    async ({ hidden, focused, minimized, flash, notify, sound }) => {
      const sender = { send: vi.fn() };
      const win = {
        isDestroyed: () => false,
        isFocused: () => focused,
        isMinimized: () => minimized,
        flashFrame: vi.fn(),
      };
      const tray = { hide: vi.fn(), notify: vi.fn(), isHidden: () => hidden, setLocale: vi.fn() };
      await register_handlers({ mainWindow: win, trayHost: tray });
      electron_mock.browser_window_from_web_contents.mockReturnValue(win);

      const notification = { title: "Title", body: "Body" };
      expect(await invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification, sender)).toBe(sound);
      expect(win.flashFrame.mock.calls).toEqual(flash ? [[true]] : []);
      expect(tray.notify.mock.calls).toEqual(notify ? [[notification]] : []);

      // 无归属或已销毁窗口安全返回 false。
      electron_mock.browser_window_from_web_contents.mockReturnValueOnce(null);
      expect(await invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification, sender)).toBe(false);
      electron_mock.browser_window_from_web_contents.mockReturnValueOnce({
        isDestroyed: () => true,
        flashFrame: vi.fn(),
      });
      expect(await invoke(IPC_CHANNEL_REQUEST_USER_ATTENTION, notification, sender)).toBe(false);
    },
  );

  it("路径选择校验固定目录并回退最近目录，空选归一取消且过滤器随语言变化", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "project-picker-"));
    const file = path.join(directory, "demo.lg");
    writeFileSync(file, "");
    try {
      let lang: AppLanguage = "EN";
      await register_handlers({ readAppLanguage: async () => lang });
      electron_mock.show_open_dialog.mockResolvedValue({ canceled: false, filePaths: [] });

      for (const default_path of [directory, "", path.join(directory, "missing"), file]) {
        await expect(
          invoke(IPC_CHANNEL_PICK_PATH, {
            kind: "project-file",
            default_path,
            default_directory: "D:/recent",
          }),
        ).resolves.toEqual({ canceled: true, paths: [] });
        expect(electron_mock.show_open_dialog).toHaveBeenLastCalledWith(
          expect.objectContaining({
            defaultPath: default_path === directory ? directory : "D:/recent",
          }),
        );
      }

      electron_mock.show_save_dialog.mockResolvedValue({ canceled: true });
      const save_request = {
        kind: "glossary-export",
        default_name: "g.xlsx",
        default_directory: null,
      };
      await invoke(IPC_CHANNEL_PICK_PATH, save_request);
      lang = "ZH";
      await invoke(IPC_CHANNEL_PICK_PATH, save_request);
      const [en_filters, zh_filters] = electron_mock.show_save_dialog.mock.calls.map(([opts]) =>
        (opts as Electron.SaveDialogOptions).filters?.map((f) => f.name),
      );
      expect(zh_filters).not.toEqual(en_filters);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("更新下载 IPC 向当前 sender 回传进度", async () => {
    const sender = { send: vi.fn() };
    await register_handlers({
      download_release: async (_req, report_progress) => {
        report_progress({
          request_id: "d-1",
          progress_percent: 42.5,
          downloaded_bytes: 425,
          total_bytes: 1000,
        });
        return { status: "downloaded", latest_version: "1.2.4", release_url: "r", zip_path: "z" };
      },
    });
    await expect(
      invoke(
        IPC_CHANNEL_UPDATE_DOWNLOAD_RELEASE,
        { request_id: "d-1", latest_version: "1.2.4" },
        sender,
      ),
    ).resolves.toMatchObject({ status: "downloaded" });
    expect(sender.send).toHaveBeenCalledWith(IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS, {
      request_id: "d-1",
      progress_percent: 42.5,
      downloaded_bytes: 425,
      total_bytes: 1000,
    });
  });
});

async function register_handlers(
  options: {
    trayHost?: import("./desktop-ipc-host").DesktopIpcHandlerOptions["trayHost"];
    mainWindow?: unknown;
    readAppLanguage?: () => Promise<AppLanguage>;
    download_release?: (request: unknown, report: (progress: unknown) => void) => Promise<unknown>;
  } = {},
): Promise<void> {
  const { register_desktop_ipc_handlers } = await import("./desktop-ipc-host");
  register_desktop_ipc_handlers({
    trayHost: options.trayHost ?? null,
    getMainWindow: () => (options.mainWindow ?? null) as never,
    getLogWindowHost: () => null,
    recordRendererDiagnostics: vi.fn() as never,
    readAppLanguage: options.readAppLanguage ?? (async () => "ZH"),
    updateService: {
      check_update: vi.fn(async () => null),
      download_release: options.download_release ?? vi.fn(async () => ({ status: "downloaded" })),
      launch_berserker: vi.fn(async () => ({ status: "launched" })),
    } as never,
  });
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = electron_mock.invoke_handlers.get(channel)!;
  const last = args.at(-1);
  const sender =
    last !== null && typeof last === "object" && "send" in last ? args.pop() : { send: vi.fn() };
  return await handler({ sender }, ...args);
}
