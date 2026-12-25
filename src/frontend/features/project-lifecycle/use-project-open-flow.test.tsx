import type { DesktopPathPickResult } from "@gui/bridge-types";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { ProjectStore } from "@frontend/app/state/project-store-registry";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import type { ProjectLoadPayload, RunProjectLoad } from "./use-project-load";
import { useProjectOpenFlow } from "./use-project-open-flow";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  upload: vi.fn(),
  loaded: vi.fn(),
  pick: vi.fn<() => Promise<DesktopPathPickResult>>(),
  error: vi.fn(),
  state: {
    settings_snapshot: { project_save_mode: "MANUAL", project_fixed_path: "" },
    refresh_settings: vi.fn(),
    open_projects: [] as ProjectStore[],
    refresh_projects: vi.fn<() => Promise<readonly ProjectStore[]>>(async () => []),
  },
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
  api_upload: mocks.upload,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({ useDesktopState: () => mocks.state }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: mocks.error }));

function create_store(project: ProjectLoadPayload["project"], temporary = false) {
  return new ProjectStore({
    ...project,
    name: project.path,
    temporary,
    loaded: true,
    file_count: 0,
    quality_rule_counts: { glossary: 0, text_preserve: 0, pre_replacement: 0, post_replacement: 0 },
    settings: null,
  });
}

const run_project_load: RunProjectLoad = async ({ request }) => {
  const { project } = await request();
  mocks.loaded(project);
  return create_store(project);
};

let root: Root;
let flow!: ReturnType<typeof useProjectOpenFlow>;

function Probe() {
  flow = useProjectOpenFlow(run_project_load);
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.state.settings_snapshot = { project_save_mode: "MANUAL", project_fixed_path: "" };
  mocks.state.open_projects = [];
  mocks.pick.mockReset().mockResolvedValue({ canceled: false, paths: ["E:/picked.lg"] });
  vi.stubGlobal(
    "desktopApp",
    create_desktop_bridge_api_mock({ methods: { pickProjectFilePath: mocks.pick } }),
  );
  mocks.api
    .mockReset()
    .mockResolvedValue({ project: { projectId: "opened", path: "E:/picked.lg" } });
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
  vi.restoreAllMocks();
});

it("按保存模式传递起始目录，支持文件选择、取消与异常后重试", async () => {
  mocks.state.settings_snapshot.project_save_mode = "FIXED";
  mocks.state.settings_snapshot.project_fixed_path = "E:/projects";
  mocks.pick
    .mockResolvedValueOnce({ canceled: true, paths: [] })
    .mockRejectedValueOnce(new Error("picker failed"))
    .mockResolvedValueOnce({ canceled: false, paths: ["E:/selected.lg"] });

  await act(async () => flow.pick_and_open());
  expect(mocks.pick).toHaveBeenLastCalledWith("E:/projects");
  expect(mocks.api).not.toHaveBeenCalled();

  await act(async () => flow.pick_and_open());
  expect(mocks.error).toHaveBeenCalledOnce();

  mocks.state.settings_snapshot.project_save_mode = "MANUAL";
  await act(async () => flow.pick_and_open());
  expect(mocks.pick).toHaveBeenLastCalledWith(undefined);
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith("/api/session/project/open", {
    path: "E:/selected.lg",
  });
});

it("预览后遇到高版本工程，二次确认只授权本次提示的版本", async () => {
  await act(async () => flow.request_preview("newer.lg"));
  mocks.api.mockRejectedValueOnce(
    new DesktopApiError({
      code: "project.newer_app_version",
      details: { target_app_version: "2.1.0", current_app_version: "1.0.0" },
    }),
  );
  await act(async () => flow.confirm());
  expect(flow.confirmation).toEqual({
    kind: "newer_version",
    path: "newer.lg",
    from_recent: false,
    target_app_version: "2.1.0",
  });
  await act(async () => flow.confirm());
  expect(mocks.api).toHaveBeenCalledWith("/api/session/project/open", {
    path: "newer.lg",
    confirmed_target_app_version: "2.1.0",
  });
  expect(flow.confirmation).toBeNull();
});

it("打开时文件消失，仅最近工程提供移除确认并允许失败后重试", async () => {
  const not_found = new DesktopApiError({ code: "project.not_found" });
  mocks.api.mockRejectedValueOnce(not_found);
  await act(async () => flow.pick_and_open());
  expect(flow.confirmation).toBeNull();
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), not_found);

  mocks.error.mockClear();
  mocks.api.mockRejectedValueOnce(not_found);
  await act(async () => flow.request_preview("missing.lg", true));
  await act(async () => flow.confirm());
  expect(flow.confirmation).toEqual({ kind: "missing_recent", path: "missing.lg" });
  expect(mocks.error).not.toHaveBeenCalled();

  const remove_error = new Error("remove failed");
  mocks.api.mockRejectedValueOnce(remove_error);
  await act(async () => flow.confirm());
  expect(flow.confirmation).toEqual({ kind: "missing_recent", path: "missing.lg" });
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), remove_error);

  await act(async () => flow.confirm());
  expect(mocks.api).toHaveBeenLastCalledWith("/api/settings/recent-projects/remove", {
    path: "missing.lg",
  });
  expect(mocks.state.refresh_settings).toHaveBeenCalledOnce();
  expect(flow.confirmation).toBeNull();
});

it("临时工程草稿且无上传时授权回收，并在交接新工程后等待列表刷新", async () => {
  const temporary = create_store({ projectId: "temporary", path: "E:/projects/project.lg" }, true);
  mocks.state.open_projects.push(temporary);
  const draft = temporary.agentChat.get_input().draft;

  mocks.pick.mockResolvedValue({ canceled: false, paths: ["saved.lg"] });
  // 有正文或上传中均不回收。
  draft.write("草稿");
  await act(async () => flow.pick_and_open());
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", { path: "saved.lg" });

  draft.clear();
  const pending = Promise.withResolvers<unknown>();
  mocks.upload.mockReturnValueOnce(pending.promise);
  const uploading = draft.upload_images([new File([], "image.png")], vi.fn());
  await act(async () => flow.pick_and_open());
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", { path: "saved.lg" });
  draft.cancel_uploads();
  pending.resolve(undefined);
  await uploading;

  // 仅空白草稿允许回收，并等列表刷新完成。
  draft.write("  ");
  const refresh = Promise.withResolvers<readonly ProjectStore[]>();
  mocks.state.refresh_projects.mockReturnValueOnce(refresh.promise);
  mocks.loaded.mockClear();
  let settled = false;
  let opening!: Promise<void>;
  await act(async () => {
    opening = flow.pick_and_open().then(() => {
      settled = true;
    });
  });
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", {
    path: "saved.lg",
    discard_temporary_project_id: temporary.snapshot.projectId,
  });
  expect(mocks.loaded).toHaveBeenCalledBefore(mocks.state.refresh_projects);
  expect(settled).toBe(false);
  await act(async () => {
    refresh.resolve([]);
    await opening;
  });
  expect(settled).toBe(true);
});
