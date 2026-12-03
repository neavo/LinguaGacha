import type { DesktopBridgeApi } from "../gui/bridge/bridge-api";
import type { DesktopBackendApiInfo, DesktopShellInfo } from "../gui/bridge/bridge-types";
import { resolve_desktop_shell_info } from "../gui/shell/shell-contract";

export const DESKTOP_BRIDGE_TEST_BASE_URL = "http://127.0.0.1:38191";

export type DesktopBridgeApiMockOverrides = {
  appVersion?: string;
  shell?: Partial<DesktopShellInfo>;
  backendApi?: Partial<DesktopBackendApiInfo>;
  methods?: Partial<Omit<DesktopBridgeApi, "shell" | "backendApi" | "appVersion">>;
};

// renderer 测试统一从这里生成 window.desktopApp，避免桥接契约在多个测试里手写漂移
export function create_desktop_bridge_api_mock(
  overrides: DesktopBridgeApiMockOverrides = {},
): DesktopBridgeApi {
  const shell: DesktopShellInfo = {
    ...resolve_desktop_shell_info("win32"),
    ...overrides.shell,
  };
  const backendApi: DesktopBackendApiInfo = {
    baseUrl: DESKTOP_BRIDGE_TEST_BASE_URL,
    ...overrides.backendApi,
  };

  return {
    initialAppLanguage: "ZH",
    rendererReady: () => {},
    appVersion: overrides.appVersion ?? "1.2.3",
    shell,
    backendApi,
    getPathForFile: () => "",
    setTitleBarTheme: () => {},
    minimizeToTray: async () => undefined,
    setAppLocale: () => undefined,
    requestUserAttention: async () => false,
    quitApp: async () => {},
    openLogWindow: async () => {},
    onWindowCloseRequest: () => {
      return () => {};
    },
    reportRendererDiagnostics: () => {},
    revealPath: async () => {},
    openExternalUrl: async () => {},
    checkUpdate: async () => null,
    downloadUpdate: async () => ({
      status: "fallback_to_release_page",
      release_url: "https://github.com/neavo/LinguaGacha/releases",
      reason: "missing_windows_zip_url",
    }),
    launchUpdate: async () => ({ status: "launched" }),
    pickProjectFilePath: async () => ({ canceled: true, paths: [] }),
    pickProjectSavePath: async () => ({ canceled: true, paths: [] }),
    pickSourceFilePaths: async () => ({ canceled: true, paths: [] }),
    pickDirectory: async () => ({ canceled: true, paths: [] }),
    pickGlossaryImportFilePath: async () => ({ canceled: true, paths: [] }),
    pickGlossaryExportPath: async () => ({ canceled: true, paths: [] }),
    pickPromptImportFilePath: async () => ({ canceled: true, paths: [] }),
    pickPromptExportFilePath: async () => ({ canceled: true, paths: [] }),
    pickGameFontFilePath: async () => ({ canceled: true, paths: [] }),
    pickGameExecutablePath: async () => ({ canceled: true, paths: [] }),
    pickSourceDirectoryPath: async () => ({ canceled: true, paths: [] }),
    ...overrides.methods,
  };
}
