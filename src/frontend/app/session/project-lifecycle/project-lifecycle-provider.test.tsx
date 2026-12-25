import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { usePageLeave, type BeforePageLeave } from "@frontend/app/navigation/page-leave-context";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import type { ProjectRenameTarget } from "@frontend/app/state/desktop-state-context";
import { create_text_resolver } from "@shared/i18n";
import { build_project_translation_stats } from "@shared/project-translation-stats";
import type { ProjectActivity } from "@shared/runtime-activity";
import { useProjectLifecycle } from "./project-lifecycle-context";
import { ProjectLifecycleProvider } from "./project-lifecycle-provider";

const api_fetch_mock = vi.hoisted(() => vi.fn());
const desktop = vi.hoisted(() => ({
  rename_project: vi.fn(),
  save_temporary_project: vi.fn(),
  apply_project_load: vi.fn(),
  apply_settings_snapshot: vi.fn(),
  settings_snapshot: { project_save_mode: "FIXED", project_fixed_path: "E:/saved" },
  refresh_settings: vi.fn(),
  open_projects: [] as Array<{ snapshot: { projectId: string; temporary: boolean } }>,
  projects: {} as Record<string, ProjectActivity>,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (load) => ({
  ...(await load<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: api_fetch_mock,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => desktop,
  useRuntimeSnapshot: () => ({ projects: desktop.projects }),
}));
vi.mock("@frontend/app/feedback/desktop-toast", async (load) => ({
  ...(await load<typeof import("@frontend/app/feedback/desktop-toast")>()),
  push_error_toast: vi.fn(),
}));

const t = create_text_resolver("zh-CN");

beforeEach(() => {
  api_fetch_mock.mockReset();
  desktop.rename_project.mockReset();
  desktop.save_temporary_project.mockReset();
  desktop.apply_project_load.mockReset();
  desktop.apply_settings_snapshot.mockReset();
  desktop.refresh_settings.mockReset();
  desktop.open_projects = [];
  desktop.projects = {};
});

it("临时工程以显式名称转正，最近工程校验非法名称并提交主干", async () => {
  const temp_target = { projectId: "temporary-project" };
  desktop.open_projects = [{ snapshot: { ...temp_target, temporary: true } }];
  desktop.save_temporary_project.mockResolvedValue({});
  const temp = rename_dialog(temp_target);
  try {
    await temp.open();
    expect(temp.read()?.querySelector("input")?.value).toBe("");
    await temp.change_name("新工程");
    await temp.confirm();
    expect(desktop.save_temporary_project).toHaveBeenCalledExactlyOnceWith({
      projectId: temp_target.projectId,
      path: "E:/saved/新工程.lg",
      allow_conflict_suffix: false,
    });
    expect(temp.read()).toBeNull();
  } finally {
    await temp.dispose();
  }

  const recent_target = { path: "E:/最近.lg" };
  const recent = rename_dialog(recent_target);
  try {
    await recent.open();
    await recent.change_name("不/合法");
    await recent.confirm();
    expect(desktop.rename_project).not.toHaveBeenCalled();

    await recent.change_name(" 改名 ");
    await recent.confirm();
    expect(desktop.rename_project).toHaveBeenCalledWith(recent_target, "改名");
    expect(recent.read()).toBeNull();
  } finally {
    await recent.dispose();
  }
});

it("已打开工程只在空闲且页面保存成功时提交，失败保留输入，周期结束关闭确认框", async () => {
  const target = { projectId: "open-project" };
  const save = vi.fn<BeforePageLeave>().mockResolvedValueOnce(false).mockResolvedValue(true);
  const dialog = rename_dialog(target, save);
  desktop.open_projects = [{ snapshot: { ...target, temporary: false } }];
  try {
    await dialog.open();
    await dialog.change_name("新名");
    desktop.projects = {
      [target.projectId]: { agent: true, batchTranslation: false, projectWrite: false },
    };
    await dialog.render();
    expect(dialog.confirm_button().disabled).toBe(true);

    desktop.projects = {};
    await dialog.render();
    await dialog.confirm();
    expect(save).toHaveBeenCalled();
    expect(desktop.rename_project).not.toHaveBeenCalled();

    const failure = new Error("Target is occupied");
    desktop.rename_project.mockRejectedValueOnce(failure);
    await dialog.confirm();
    expect(push_error_toast).toHaveBeenCalledWith(t("app.feedback.rename_failed"), failure);
    expect(dialog.read()?.querySelector("input")?.value).toBe("新名");

    desktop.open_projects = [];
    await dialog.render();
    expect(dialog.read()).toBeNull();
  } finally {
    await dialog.dispose();
  }
});

it("按路径打开统一先预览再确认，最近工程预览缺失直接转移除确认", async () => {
  const before_open = vi.fn<BeforePageLeave>(async () => true);
  const show_project = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let lifecycle!: ReturnType<typeof useProjectLifecycle>;
  /** 通过页面共用的会话入口发起请求，保留真实的预览与确认流程。 */
  function Probe() {
    lifecycle = useProjectLifecycle();
    return null;
  }

  const primary = () =>
    document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!;
  const path = "E:/拖入.lg";
  const project = { projectId: "opened", path };
  api_fetch_mock
    .mockResolvedValueOnce({
      preview: {
        file_paths: ["a.txt"],
        created_at: "2026-11-24T17:23:15",
        updated_at: "2026-11-24T17:53:28",
        translation_stats: build_project_translation_stats([]),
      },
    })
    .mockResolvedValueOnce({ project })
    .mockResolvedValueOnce({ settings: desktop.settings_snapshot });
  desktop.apply_project_load.mockReturnValue({
    snapshot: { ...project, temporary: false },
  });

  try {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <PageLeaveProvider>
            <ProjectLifecycleProvider before_open={before_open} show_project={show_project}>
              <Probe />
            </ProjectLifecycleProvider>
          </PageLeaveProvider>
        </LocaleProvider>,
      ),
    );

    await act(async () => lifecycle.request_open(path));
    expect(lifecycle.previewing_project).toBe(true);
    expect(before_open).not.toHaveBeenCalled();
    expect(api_fetch_mock).toHaveBeenCalledExactlyOnceWith(
      "/api/session/project/preview",
      { path },
      expect.any(AbortSignal),
    );
    await act(async () => primary().click());
    expect(api_fetch_mock).toHaveBeenCalledWith("/api/session/project/open", { path });
    expect(show_project).toHaveBeenCalledWith(project.projectId, undefined);
    expect(lifecycle.previewing_project).toBe(false);

    // 同一缺失错误只有来自最近工程时才允许移除记录。
    api_fetch_mock.mockClear();
    before_open.mockClear();
    const missing = new DesktopApiError({ code: "project.not_found" });
    api_fetch_mock.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing);
    await act(async () => lifecycle.request_open("E:/失效.lg"));
    expect(primary().disabled).toBe(true);
    expect(push_error_toast).toHaveBeenCalledWith(expect.any(String), missing);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!.click(),
    );
    expect(lifecycle.previewing_project).toBe(false);
    expect(document.querySelector('[data-slot="alert-dialog-content"]')).toBeNull();

    await act(async () => lifecycle.request_open("E:/缺失.lg", { from_recent: true }));
    expect(lifecycle.previewing_project).toBe(false);
    await act(async () => primary().click());
    expect(before_open).not.toHaveBeenCalled();
    expect(api_fetch_mock).toHaveBeenLastCalledWith("/api/settings/recent-projects/remove", {
      path: "E:/缺失.lg",
    });
    expect(desktop.refresh_settings).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

function rename_dialog(target: ProjectRenameTarget, save?: BeforePageLeave) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function RenameButton() {
    const { request_rename } = useProjectLifecycle();
    const { register_before_leave } = usePageLeave();
    useEffect(() => {
      if (save && "projectId" in target)
        return register_before_leave(save, { kind: "project", projectId: target.projectId });
    }, [register_before_leave]);
    return <button onClick={() => request_rename(target, "原名.lg")}>{t("project.rename")}</button>;
  }
  const render = () =>
    act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <PageLeaveProvider>
            <ProjectLifecycleProvider before_open={async () => true} show_project={() => {}}>
              <RenameButton />
            </ProjectLifecycleProvider>
          </PageLeaveProvider>
        </LocaleProvider>,
      ),
    );
  const read = () => document.querySelector('[role="dialog"]');
  const confirm_button = () =>
    [...read()!.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith(t("app.action.confirm")),
    )!;
  return {
    render,
    read,
    confirm_button,
    async open() {
      await render();
      await act(async () => host.querySelector("button")!.click());
    },
    change_name: (name: string) =>
      act(async () => {
        const input = read()!.querySelector("input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          name,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    confirm: () => act(async () => confirm_button().click()),
    async dispose() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
