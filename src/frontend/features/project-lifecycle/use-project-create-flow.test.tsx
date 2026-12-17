import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { ProjectStore } from "@frontend/app/state/project-store-registry";
import {
  PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
  read_project_language_preference,
} from "@frontend/features/project-language/project-language-preference";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { useProjectCreateFlow } from "./use-project-create-flow";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  error: vi.fn(),
  state: {
    settings_snapshot: { project_save_mode: "SOURCE", project_fixed_path: "" },
    refresh_settings: vi.fn(),
  },
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({ useDesktopState: () => mocks.state }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: mocks.error }));

const store = new ProjectStore({
  projectId: "temporary",
  path: "E:/projects/project.lg",
  name: "project.lg",
  temporary: true,
  loaded: true,
  file_count: 0,
  quality_rule_counts: { glossary: 0, text_preserve: 0, pre_replacement: 0, post_replacement: 0 },
  settings: null,
});
let flow!: ReturnType<typeof useProjectCreateFlow>;
let root: Root;

function Probe() {
  flow = useProjectCreateFlow(async ({ request }) => {
    await request();
    return store;
  });
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.state.settings_snapshot = { project_save_mode: "SOURCE", project_fixed_path: "" };
  mocks.api.mockImplementation(async (route: string) =>
    route.endsWith("/default-name") ? { project_name: "game" } : { project: store.snapshot },
  );
  vi.stubGlobal(
    "desktopApp",
    create_desktop_bridge_api_mock({
      methods: {
        pickProjectSavePath: vi.fn(async () => ({ canceled: false, paths: ["E:/manual.lg"] })),
        pickDirectory: vi.fn(async () => ({ canceled: false, paths: ["E:/fixed"] })),
      },
    }),
  );
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <LocaleProvider locale="zh-CN">
        <Probe />
      </LocaleProvider>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
  vi.unstubAllGlobals();
});

it("按确认语言创建临时工程并记住偏好，失败时保留原偏好", async () => {
  const chosen = { source_language: "EN", target_language: "JA" } as const;
  await expect(flow.create_temporary_project(chosen)).resolves.toBe(store);
  expect(window.desktopApp.pickProjectSavePath).not.toHaveBeenCalled();
  expect(read_project_language_preference()).toEqual(chosen);

  mocks.api.mockRejectedValueOnce(new Error("busy"));
  await expect(
    flow.create_temporary_project({ source_language: "KO", target_language: "ZH" }),
  ).resolves.toBeNull();
  expect(mocks.error).toHaveBeenCalledOnce();
  expect(read_project_language_preference()).toEqual(chosen);
});

it("按 SOURCE、无锚点另存为与 FIXED 首次设目录解析保存路径", async () => {
  const anchor_paths = ["E:/sources/game/data.txt", "E:/sources/game/notes.txt"];
  await expect(flow.resolve_project_save_path({ anchor_paths })).resolves.toBe(
    "E:/sources/game/game.lg",
  );
  expect(mocks.api).toHaveBeenCalledWith("/api/session/project/default-name", {
    source_paths: anchor_paths,
  });

  await expect(flow.resolve_project_save_path({ custom_name: "新工程" })).resolves.toBe(
    "E:/manual.lg",
  );
  expect(window.desktopApp.pickProjectSavePath).toHaveBeenCalledWith("新工程.lg");

  mocks.state.settings_snapshot.project_save_mode = "FIXED";
  await expect(flow.resolve_project_save_path({ custom_name: "新工程" })).resolves.toBe(
    "E:/fixed/新工程.lg",
  );
  expect(mocks.api).toHaveBeenCalledWith("/api/settings/update", {
    project_fixed_path: "E:/fixed",
  });
  expect(mocks.state.refresh_settings).toHaveBeenCalledOnce();
});
