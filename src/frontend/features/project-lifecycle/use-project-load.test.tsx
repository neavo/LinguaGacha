import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { useProjectLoad } from "./use-project-load";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  error: vi.fn(),
  state: {
    apply_project_load: vi.fn(),
    before_open: vi.fn(async () => true),
    apply_settings_snapshot: vi.fn(),
  },
  show_project: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({ useDesktopState: () => mocks.state }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.error,
  run_modal_progress_toast: ({ task }: { task: () => Promise<unknown> }) => task(),
}));

const opened_project = { projectId: "opened", path: "E:/renamed.lg", temporary: false };
const store = { snapshot: opened_project };
let root: Root;
let load!: ReturnType<typeof useProjectLoad>;

function Probe() {
  load = useProjectLoad(mocks.state.before_open, mocks.show_project);
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.api.mockReset().mockResolvedValue({});
  mocks.state.apply_project_load.mockReturnValue(store);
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
});

it("正式工程更新最近记录且登记失败不阻断，临时工程不进入最近记录", async () => {
  const snapshot = { settings: { recent_projects: [{ path: opened_project.path }] } };
  const agent_input_request = { text: "处理素材" };
  mocks.api.mockResolvedValueOnce(snapshot);

  await expect(
    load({
      message: "loading",
      request: async () => ({ project: opened_project }),
      agent_input_request,
    }),
  ).resolves.toBe(store);
  expect(mocks.show_project).toHaveBeenCalledWith(opened_project.projectId, agent_input_request);
  expect(mocks.api).toHaveBeenCalledWith("/api/settings/recent-projects/add", {
    path: opened_project.path,
  });
  expect(mocks.state.apply_settings_snapshot).toHaveBeenCalledWith(snapshot);

  // 登记最近工程失败仅反馈错误，工程仍视为加载成功。
  const recent_error = new Error("recent unavailable");
  mocks.api.mockRejectedValueOnce(recent_error);
  await expect(
    load({ message: "loading", request: async () => ({ project: opened_project }) }),
  ).resolves.toBe(store);
  expect(mocks.error).toHaveBeenCalledWith(expect.any(String), recent_error);

  // 临时工程不写最近记录。
  mocks.api.mockClear();
  const temporary = { projectId: "temporary", path: "E:/projects/project.lg", temporary: true };
  const temp_store = { snapshot: temporary };
  mocks.state.apply_project_load.mockReturnValueOnce(temp_store);
  await expect(
    load({ message: "loading", request: async () => ({ project: temporary }) }),
  ).resolves.toBe(temp_store);
  expect(mocks.api).not.toHaveBeenCalled();
});

it("离页保存被拒绝或请求失败均不交接会话和最近记录", async () => {
  mocks.state.before_open.mockResolvedValueOnce(false);
  const request = vi.fn();
  await expect(load({ message: "loading", request })).resolves.toBeNull();
  expect(request).not.toHaveBeenCalled();

  const failure = new Error("request failed");
  await expect(
    load({
      message: "loading",
      minimum_progress_ms: 1500,
      request: async () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(mocks.show_project).not.toHaveBeenCalled();
  expect(mocks.api).not.toHaveBeenCalled();
});
