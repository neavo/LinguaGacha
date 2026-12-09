import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IPC_CHANNEL_PICK_PATH,
  IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
  IPC_CHANNEL_WINDOW_CLOSE_REQUEST,
} from "../gui-ipc-contract";
import { DESKTOP_BRIDGE_GLOBAL_NAME, type DesktopBridgeApi } from "../bridge/bridge-api";

const LAST_DIR_KEY = "linguagacha:dialog:last-directory-workaround";

const electron_mock = vi.hoisted(() => ({
  exposed_name: "",
  exposed_api: null as DesktopBridgeApi | null,
  send: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  remove_listener: vi.fn(),
  get_path_for_file: vi.fn(() => "E:/demo/source.txt"),
}));

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: DesktopBridgeApi) => {
      electron_mock.exposed_name = name;
      electron_mock.exposed_api = api;
    },
  },
  ipcRenderer: {
    send: electron_mock.send,
    invoke: electron_mock.invoke,
    on: electron_mock.on,
    removeListener: electron_mock.remove_listener,
  },
  webUtils: { getPathForFile: electron_mock.get_path_for_file },
}));

describe("preload desktop bridge", () => {
  const original_argv = [...process.argv];

  afterEach(() => {
    process.argv = [...original_argv];
    electron_mock.exposed_name = "";
    electron_mock.exposed_api = null;
    vi.restoreAllMocks();
    localStorage.clear();
    vi.resetModules();
  });

  async function load_bridge(): Promise<DesktopBridgeApi> {
    process.argv = [
      ...original_argv.slice(0, 2),
      "--backend-api-base-url=http://127.0.0.1:7788",
      "--app-version=1.2.3",
      "--app-language=JA",
    ];
    await import("./index");
    return electron_mock.exposed_api!;
  }

  it("在隔离上下文暴露受控桥接、启动参数及订阅解除能力", async () => {
    const bridge = await load_bridge();
    expect(electron_mock.exposed_name).toBe(DESKTOP_BRIDGE_GLOBAL_NAME);
    expect(bridge).toMatchObject({
      appVersion: "1.2.3",
      initialAppLanguage: "JA",
      backendApi: { baseUrl: "http://127.0.0.1:7788" },
    });
    expect(bridge.getPathForFile({} as File)).toBe("E:/demo/source.txt");

    const callback = vi.fn();
    const unsubscribe = bridge.onWindowCloseRequest(callback);
    const listener = electron_mock.on.mock.calls[0]?.[1] as (() => void) | undefined;
    listener?.();
    unsubscribe();
    expect(callback).toHaveBeenCalledOnce();
    expect(electron_mock.remove_listener).toHaveBeenCalledWith(
      IPC_CHANNEL_WINDOW_CLOSE_REQUEST,
      listener,
    );
  });

  it("路径选择共享本地最近目录、取消不覆盖、正确提取跨平台父目录且在 storage 异常时降级", async () => {
    const bridge = await load_bridge();
    electron_mock.invoke
      .mockResolvedValueOnce({ canceled: false, paths: ["E:/novel/a.txt"] })
      .mockResolvedValueOnce({ canceled: false, paths: ["F:/games/demo"] })
      .mockResolvedValueOnce({ canceled: true, paths: [] });

    await bridge.pickSourceFilePaths();
    expect(localStorage.getItem(LAST_DIR_KEY)).toBe("E:/novel");
    await bridge.pickSourceDirectoryPath();
    expect(electron_mock.invoke).toHaveBeenNthCalledWith(2, IPC_CHANNEL_PICK_PATH, {
      kind: "source-directory",
      default_directory: "E:/novel",
    });
    expect(localStorage.getItem(LAST_DIR_KEY)).toBe("F:/games/demo");
    await bridge.pickPromptImportFilePath();
    expect(localStorage.getItem(LAST_DIR_KEY)).toBe("F:/games/demo");

    for (const [selected, expected] of [
      ["C:\\folder\\book.lg", "C:\\folder"],
      ["C:\\folder\\", "C:\\"],
      ["C:\\", "C:\\"],
      ["\\\\server\\share\\book.lg", "\\\\server\\share"],
    ] as const) {
      electron_mock.invoke.mockResolvedValueOnce({ canceled: false, paths: [selected] });
      await bridge.pickProjectFilePath();
      expect(localStorage.getItem(LAST_DIR_KEY)).toBe(expected);
    }

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    electron_mock.invoke.mockResolvedValueOnce({ canceled: false, paths: ["E:/project/demo.lg"] });
    await expect(bridge.pickProjectFilePath()).resolves.toEqual({
      canceled: false,
      paths: ["E:/project/demo.lg"],
    });
  });

  it("下载更新按 request_id 隔离进度并在完成后解绑监听", async () => {
    const bridge = await load_bridge();
    electron_mock.invoke.mockImplementationOnce(async () => {
      const listener = electron_mock.on.mock.calls[0]?.[1] as
        | ((event: unknown, progress: unknown) => void)
        | undefined;
      listener?.({}, { request_id: "other-request", progress_percent: 7 });
      listener?.({}, { request_id: "update-download-1", progress_percent: 45.5 });
      return { status: "downloaded", latest_version: "1.2.4", release_url: "r", zip_path: "z" };
    });

    const values: number[] = [];
    await bridge.downloadUpdate({ latest_version: "1.2.4" }, (p) =>
      values.push(p.progress_percent),
    );
    expect(values).toEqual([45.5]);
    expect(electron_mock.remove_listener).toHaveBeenCalledWith(
      IPC_CHANNEL_UPDATE_DOWNLOAD_PROGRESS,
      expect.any(Function),
    );
  });
});
