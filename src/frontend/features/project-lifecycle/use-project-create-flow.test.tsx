import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { ProjectStore } from "@frontend/app/state/project-store-registry";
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
  path: "E:/userdata/temp/project.lg",
  name: "project.lg",
  temporary: true,
  loaded: true,
  file_count: 0,
  quality_rule_counts: { glossary: 0, text_preserve: 0, pre_replacement: 0, post_replacement: 0 },
  settings: null,
});
let flow: ReturnType<typeof useProjectCreateFlow>;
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
  mocks.api.mockImplementation(async (route: string) => {
    if (route.endsWith("/default-name")) return { project_name: "game" };
    return { project: store.snapshot };
  });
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
  vi.unstubAllGlobals();
});

it("直接创建临时工程，不预先解析正式保存路径", async () => {
  await expect(flow.create_temporary_project()).resolves.toBe(store);
  expect(mocks.api).toHaveBeenCalledOnce();
  expect(mocks.api.mock.calls[0]?.[0]).toBe("/api/session/project/create-temporary");
  expect(window.desktopApp.pickProjectSavePath).not.toHaveBeenCalled();
});

it("SOURCE 按素材名称和目录解析转正路径", async () => {
  const anchor_paths = ["E:/sources/game/data.txt", "E:/sources/game/notes.txt"];
  await expect(flow.resolve_project_save_path({ anchor_paths })).resolves.toBe(
    "E:/sources/game/game.lg",
  );
  expect(mocks.api).toHaveBeenCalledWith("/api/session/project/default-name", {
    source_paths: anchor_paths,
  });
});

it("显式名称在无来源的 SOURCE 模式下进入另存为", async () => {
  await expect(flow.resolve_project_save_path({ custom_name: "新工程" })).resolves.toBe(
    "E:/manual.lg",
  );
  expect(window.desktopApp.pickProjectSavePath).toHaveBeenCalledWith("新工程.lg");
});

it("FIXED 首次选择目录后保存设置并解析目标", async () => {
  mocks.state.settings_snapshot.project_save_mode = "FIXED";
  await expect(flow.resolve_project_save_path({ custom_name: "新工程" })).resolves.toBe(
    "E:/fixed/新工程.lg",
  );
  expect(mocks.api).toHaveBeenCalledWith("/api/settings/update", {
    project_fixed_path: "E:/fixed",
  });
  expect(mocks.state.refresh_settings).toHaveBeenCalledOnce();
});
