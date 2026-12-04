import type { DesktopPathPickResult } from "@gui/bridge-types";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { ProjectStore } from "@frontend/app/state/project-store-registry";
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
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.error,
}));

let root: Root | null;
let desktop_descriptor: PropertyDescriptor | undefined;

/** 用真实 Store 承载工程回执和 Agent 草稿。 */
function create_project_store(project: ProjectLoadPayload["project"], temporary = false) {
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

/** 执行请求并记录交给公共加载流程的工程回执。 */
const run_project_load: RunProjectLoad = async ({ request }) => {
  const { project } = await request();
  mocks.loaded(project);
  return create_project_store(project);
};

let flow: ReturnType<typeof useProjectOpenFlow>;

/** 直接观察 Hook 的公开状态，页面测试负责控件接线与展示。 */
function Probe() {
  flow = useProjectOpenFlow(run_project_load);
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.state.settings_snapshot = { project_save_mode: "MANUAL", project_fixed_path: "" };
  mocks.state.open_projects = [];
  desktop_descriptor = Object.getOwnPropertyDescriptor(window, "desktopApp");
  mocks.pick.mockReset().mockResolvedValue({ canceled: false, paths: ["E:/picked.lg"] });
  Object.defineProperty(window, "desktopApp", {
    configurable: true,
    value: create_desktop_bridge_api_mock({ methods: { pickProjectFilePath: mocks.pick } }),
  });
  mocks.api
    .mockReset()
    .mockResolvedValue({ project: { projectId: "opened", path: "E:/picked.lg" } });
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root!.render(
      <LocaleProvider locale="zh-CN">
        <Probe />
      </LocaleProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
  if (desktop_descriptor) Object.defineProperty(window, "desktopApp", desktop_descriptor);
  else Reflect.deleteProperty(window, "desktopApp");
});

it.each([
  ["FIXED", "E:/projects"],
  ["MANUAL", undefined],
] as const)("保存模式 %s 决定打开工程的起始目录", async (mode, expected) => {
  mocks.state.settings_snapshot.project_save_mode = mode;
  mocks.state.settings_snapshot.project_fixed_path = "E:/projects";
  await act(async () => flow.open_project());
  expect(mocks.pick).toHaveBeenCalledWith(expected);
});

it("确认版本后按同一工程和目标版本重新打开", async () => {
  mocks.api.mockRejectedValueOnce(
    new DesktopApiError({
      code: "project.newer_app_version",
      details: { target_app_version: "2.1.0", current_app_version: "1.0.0" },
    }),
  );
  await act(async () => flow.open_project("newer.lg"));
  expect(flow.pending_confirmation).toMatchObject({
    path: "newer.lg",
    target_app_version: "2.1.0",
  });
  await act(async () => {
    await flow.confirm_open();
  });
  expect(mocks.api).toHaveBeenCalledWith("/api/session/project/open", {
    path: "newer.lg",
    confirmed_target_app_version: "2.1.0",
  });
  expect(flow.pending_confirmation).toBeNull();
});

it("最近工程缺失确认移除，移除失败保留恢复入口", async () => {
  mocks.api.mockRejectedValueOnce(new DesktopApiError({ code: "project.not_found" }));
  await act(async () => {
    await flow.open_project("missing.lg", true);
  });
  expect(flow.missing_recent_project?.path).toBe("missing.lg");
  expect(mocks.error).not.toHaveBeenCalled();
  const error = new Error("remove failed");
  mocks.api.mockRejectedValueOnce(error);
  await act(async () => flow.handle_recent_project_remove("missing.lg"));
  expect(flow.missing_recent_project?.path).toBe("missing.lg");
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), error);
  await act(async () => flow.handle_recent_project_remove("missing.lg"));
  expect(mocks.api).toHaveBeenLastCalledWith("/api/settings/recent-projects/remove", {
    path: "missing.lg",
  });
  expect(mocks.state.refresh_settings).toHaveBeenCalledOnce();
  expect(flow.missing_recent_project).toBeNull();
});

it("普通打开失败显示加载错误", async () => {
  const error = new DesktopApiError({ code: "project.not_found" });
  mocks.api.mockRejectedValueOnce(error);
  await act(async () => {
    await flow.open_project("picked.lg");
  });
  expect(flow.missing_recent_project).toBeNull();
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), error);
});

it("草稿为空时授权回收，登记目标后等待列表刷新", async () => {
  const temporary = create_project_store(
    {
      projectId: "temporary",
      path: "E:/projects/project.lg",
    },
    true,
  );
  mocks.state.open_projects.push(temporary);
  const draft = temporary.agentChat.get_input().draft;
  draft.write("草稿");
  await act(async () => flow.open_project("saved.lg"));
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", { path: "saved.lg" });

  draft.clear();
  const pending = Promise.withResolvers<unknown>();
  mocks.upload.mockReturnValueOnce(pending.promise);
  const uploading = draft.upload_images([new File([], "image.png")], vi.fn());
  await act(async () => flow.open_project("saved.lg"));
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", { path: "saved.lg" });
  draft.cancel_uploads();
  pending.resolve(undefined);
  await uploading;
  expect(mocks.state.refresh_projects).not.toHaveBeenCalled();

  draft.write("  ");
  const project = { projectId: "opened", path: "E:/resolved.lg" };
  const refresh = Promise.withResolvers<readonly ProjectStore[]>();
  mocks.api.mockResolvedValueOnce({ project });
  mocks.loaded.mockClear();
  mocks.state.refresh_projects.mockReturnValueOnce(refresh.promise);
  const settled = vi.fn();
  let opening!: Promise<void>;
  await act(async () => {
    opening = flow.open_project("saved.lg").then(settled);
  });
  expect(mocks.api).toHaveBeenLastCalledWith("/api/session/project/open", {
    path: "saved.lg",
    discard_temporary_project_id: temporary.snapshot.projectId,
  });
  expect(mocks.loaded).toHaveBeenCalledWith(project);
  expect(mocks.loaded).toHaveBeenCalledBefore(mocks.state.refresh_projects);
  expect(settled).not.toHaveBeenCalled();
  await act(async () => {
    refresh.resolve([]);
    await opening;
  });
});

it("文件窗口选中即打开工程", async () => {
  mocks.pick.mockResolvedValueOnce({ canceled: false, paths: ["E:/selected.lg"] });
  await act(async () => flow.open_project());
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith("/api/session/project/open", {
    path: "E:/selected.lg",
  });
});

it("取消文件窗口时结束打开意图", async () => {
  mocks.pick.mockResolvedValueOnce({ canceled: true, paths: [] });
  await act(async () => flow.open_project());
  expect(mocks.api).not.toHaveBeenCalled();
  expect(mocks.error).not.toHaveBeenCalled();
});

it("文件窗口失败反馈错误，重试仍能选择并加载", async () => {
  const error = new Error("picker failed");
  mocks.pick.mockRejectedValueOnce(error);
  await act(async () => flow.open_project());
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), error);
  await act(async () => flow.open_project());
  expect(mocks.api).toHaveBeenCalledWith("/api/session/project/open", { path: "E:/picked.lg" });
});
