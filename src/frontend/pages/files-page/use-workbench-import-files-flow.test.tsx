import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api_fetch, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import {
  read_progress_toast,
  run_modal_progress_toast,
} from "@frontend/app/feedback/desktop-toast";
import type {
  ProjectWriteCommitter,
  ProjectWriteResultPayload,
} from "@frontend/app/state/desktop-project-write";
import type {
  WorkbenchCommandPlan,
  WorkbenchCommandPlanningState,
  WorkbenchImportFilesPreview,
} from "@shared/workbench/workbench-command-planner";
import type { WorkbenchDialogState } from "@frontend/pages/files-page/types";
import {
  close_dialog_state,
  useWorkbenchImportFilesFlow,
  type WorkbenchImportFilesFlow,
} from "@frontend/pages/files-page/use-workbench-import-files-flow";

const error_toast = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/feedback/desktop-toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@frontend/app/feedback/desktop-toast")>()),
  push_error_toast: error_toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
}));

const api_fetch_mock = vi.mocked(api_fetch);
type HookSnapshot = { flow: WorkbenchImportFilesFlow; dialog_state: WorkbenchDialogState };

function make_state(): WorkbenchCommandPlanningState {
  return { files: [{ file_path: "old.txt" }], section_revisions: { files: 1, items: 2 } };
}

function HookProbe(props: {
  state: WorkbenchCommandPlanningState;
  temporary?: boolean;
  save_temporary_project?: (opts: {
    projectId: string;
    anchor_paths: readonly string[];
  }) => Promise<{ snapshot: Readonly<{ projectId: string }> } | null>;
  commit_project_write?: ProjectWriteCommitter;
  run_project_file_write?: (
    plan: WorkbenchCommandPlan,
    request: (body: Record<string, unknown>) => Promise<ProjectWriteResultPayload>,
  ) => Promise<ProjectWriteResultPayload>;
  push_toast?: (kind: "info" | "success" | "warning" | "error", message: string) => unknown;
  onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
  const [dialog_state, set_dialog_state] = useState<WorkbenchDialogState>(close_dialog_state());
  const flow = useWorkbenchImportFilesFlow({
    readonly: false,
    project: {
      projectId: "project",
      path: "E:/demo/project.lg",
      temporary: props.temporary ?? false,
    },
    dialog_state,
    get_planning_state: () => props.state,
    run_modal_progress_toast,
    run_project_file_write:
      props.run_project_file_write ?? (async (plan, req) => req(plan.requestBody)),
    commit_project_write:
      props.commit_project_write ??
      (async ({ run }) => ({
        payload: await run(),
        write_result: { accepted: true, changes: [] },
      })),
    save_temporary_project: props.save_temporary_project ?? vi.fn(async () => null),
    set_dialog_state,
    set_dialog_submitting: (submitting) =>
      set_dialog_state((prev) => (prev.kind === null ? prev : { ...prev, submitting })),
    push_toast: props.push_toast ?? vi.fn(),
    t: (key) => key,
  });
  useEffect(() => {
    props.onSnapshot({ flow, dialog_state });
  }, [dialog_state, flow, props]);
  return null;
}

describe("useWorkbenchImportFilesFlow", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    api_fetch_mock.mockReset();
    error_toast.mockReset();
  });

  async function mount_hook(
    options: Omit<Parameters<typeof HookProbe>[0], "state" | "onSnapshot"> & {
      state?: WorkbenchCommandPlanningState;
    } = {},
  ): Promise<() => HookSnapshot> {
    let current: HookSnapshot | undefined;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <HookProbe
          {...options}
          state={options.state ?? make_state()}
          onSnapshot={(s) => {
            current = s;
          }}
        />,
      );
    });
    return () => {
      if (!current) throw new Error("未捕获快照");
      return current;
    };
  }

  it.each(["backup", "order", null])(
    "游戏备份与 Godot 顺序确认在 %s 处取消，完成后带序导入",
    async (cancel) => {
      const game_root = "C:/games/demo";
      const orders = [{ game_root, ordered_pcks: ["patch.pck", "base.pck"] }];
      api_fetch_mock
        .mockResolvedValueOnce({
          files_revision: 1,
          files: [{ source_path: game_root, file_path: "demo.godot", conflict: false }],
          contains_game: true,
          godot_packs: [{ game_root, game_name: "demo", external_pcks: ["base.pck", "patch.pck"] }],
        })
        .mockResolvedValueOnce({ accepted: true, changes: [] });
      const get = await mount_hook();

      let pending!: Promise<void>;
      await act(async () => {
        pending = get().flow.request_add_files_from_paths([game_root]);
      });
      expect(get().flow.godot_pack_order.dialog_props.games).toHaveLength(0);
      await act(async () => get().flow.game_backup_confirm.finish(cancel !== "backup"));
      if (cancel === "backup") {
        await pending;
        expect(get().dialog_state.kind).toBeNull();
        expect(api_fetch_mock).toHaveBeenCalledTimes(1);
        return;
      }

      expect(get().flow.godot_pack_order.dialog_props.games).toHaveLength(1);
      await act(async () => {
        get().flow.godot_pack_order.finish(cancel ? null : orders);
        await pending;
      });
      if (cancel) {
        expect(get().dialog_state.kind).toBeNull();
        expect(api_fetch_mock).toHaveBeenCalledTimes(1);
        return;
      }
      await act(async () => get().flow.confirm_dialog());
      expect(api_fetch_mock).toHaveBeenLastCalledWith(
        "/api/workbench/files/import",
        expect.objectContaining({ godot_pack_orders: orders }),
      );
    },
  );

  it("同名与继承分支：取消不提交、跳过仅导入新增、确认替换与继承合并提交", async () => {
    const mixed = {
      files_revision: 1,
      files: [
        { source_path: "C:/source/new.txt", file_path: "new.txt", conflict: false },
        { source_path: "C:/source/old.txt", file_path: "old.txt", conflict: true },
      ],
    };
    const get = await mount_hook();

    // 1. 取消同名确认
    api_fetch_mock.mockResolvedValueOnce(mixed);
    await act(async () =>
      get().flow.request_add_files_from_paths(["C:/source/new.txt", "C:/source/old.txt"]),
    );
    expect(get().dialog_state).toMatchObject({
      kind: "confirm-import-files",
      file_paths: ["old.txt"],
    });
    await act(async () => get().flow.close_dialog());
    expect(get().dialog_state.kind).toBeNull();
    expect(api_fetch_mock).toHaveBeenCalledTimes(1);

    // 2. 跳过同名 + 不继承 -> 仅提交新增
    api_fetch_mock
      .mockResolvedValueOnce(mixed)
      .mockResolvedValueOnce({ accepted: true, changes: [] });
    await act(async () =>
      get().flow.request_add_files_from_paths(["C:/source/new.txt", "C:/source/old.txt"]),
    );
    await act(async () => get().flow.secondary_dialog());
    expect(get().dialog_state).toMatchObject({
      kind: "inherit-import-files",
      file_paths: ["new.txt"],
    });
    await act(async () => get().flow.secondary_dialog());
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({
        files: [{ source_path: "C:/source/new.txt", file_path: "new.txt" }],
        conflict_action: "skip",
        inheritance_mode: "none",
        expected_section_revisions: { files: 1, items: 2 },
      }),
    );

    // 3. 确认替换 + 继承 -> 两者一并提交
    api_fetch_mock
      .mockResolvedValueOnce(mixed)
      .mockResolvedValueOnce({ accepted: true, changes: [] });
    await act(async () =>
      get().flow.request_add_files_from_paths(["C:/source/new.txt", "C:/source/old.txt"]),
    );
    await act(async () => get().flow.confirm_dialog());
    await act(async () => get().flow.confirm_dialog());
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({
        files: [
          { source_path: "C:/source/new.txt", file_path: "new.txt" },
          { source_path: "C:/source/old.txt", file_path: "old.txt" },
        ],
        conflict_action: "replace",
        inheritance_mode: "inherit",
      }),
    );
  });

  it("预览与提交阶段修订变化：预览采纳后端快照，提交前/中修订冲突重新准备名称", async () => {
    const state = make_state();
    state.files = [];
    const preview_defer = Promise.withResolvers<WorkbenchImportFilesPreview>();
    api_fetch_mock.mockReturnValueOnce(preview_defer.promise);

    let trigger_conflict = true;
    const get = await mount_hook({
      state,
      run_project_file_write: async (plan, req) => {
        if (trigger_conflict) {
          trigger_conflict = false;
          state.section_revisions.files = 3;
          throw new DesktopApiError({ code: "data.revision_conflict" });
        }
        return req(plan.requestBody);
      },
    });

    // 1. 预览期间 revision 变化仍信任后端预览修订与冲突判断
    let preview_promise!: Promise<void>;
    await act(async () => {
      preview_promise = get().flow.request_add_files_from_paths(["C:/source/game"]);
    });
    state.section_revisions.files = 2;
    await act(async () => {
      preview_defer.resolve({
        files_revision: 2,
        contains_game: false,
        files: [{ source_path: "C:/source/game", file_path: "game_1", conflict: false }],
      });
      await preview_promise;
    });

    // 2. 提交时遇到 revision_conflict 重新 preview 获得新名称，再次提交成功
    api_fetch_mock
      .mockResolvedValueOnce({
        files_revision: 3,
        files: [{ source_path: "C:/source/game", file_path: "game_2", conflict: false }],
      })
      .mockResolvedValueOnce({ accepted: true, changes: [] });
    await act(async () => get().flow.secondary_dialog());
    expect(get().dialog_state).toMatchObject({
      kind: "inherit-import-files",
      file_paths: ["game_2"],
      submitting: false,
    });

    await act(async () => get().flow.secondary_dialog());
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({
        files: [{ source_path: "C:/source/game", file_path: "game_2" }],
        expected_section_revisions: { files: 3, items: 2 },
      }),
    );
  });

  it.each(["empty", "error"])(
    "重新准备失败（%s）关闭旧确认，后续导入只提交新请求",
    async (failure) => {
      const state = make_state();
      api_fetch_mock.mockResolvedValueOnce({
        files_revision: 1,
        files: [{ source_path: "C:/source/old.txt", file_path: "old.txt", conflict: true }],
      });
      const get = await mount_hook({ state });

      await act(async () => get().flow.request_add_files_from_paths(["C:/source/old.txt"]));
      await act(async () => get().flow.confirm_dialog());
      expect(get().dialog_state.kind).toBe("inherit-import-files");

      state.section_revisions.files = 2;
      const pending = Promise.withResolvers<WorkbenchImportFilesPreview>();
      api_fetch_mock.mockReturnValueOnce(pending.promise);
      let prep!: Promise<boolean>;
      await act(async () => {
        prep = get().flow.confirm_dialog();
      });
      expect(get().dialog_state).toEqual(close_dialog_state());

      const err = new Error("prepare failed");
      await act(async () => {
        if (failure === "empty")
          pending.resolve({ files: [], contains_game: false, files_revision: 2 });
        else pending.reject(err);
        await prep;
      });
      expect(error_toast).toHaveBeenCalledExactlyOnceWith(
        "app.feedback.operation_failed",
        failure === "empty" ? "workbench_page.feedback.no_valid_file" : err,
      );
      expect(await get().flow.confirm_dialog()).toBe(false);

      api_fetch_mock
        .mockResolvedValueOnce({
          files_revision: 2,
          files: [{ source_path: "C:/source/new.txt", file_path: "new.txt", conflict: false }],
        })
        .mockResolvedValueOnce({ accepted: true, changes: [] });
      await act(async () => get().flow.request_add_files_from_paths(["C:/source/new.txt"]));
      await act(async () => get().flow.secondary_dialog());
      expect(
        api_fetch_mock.mock.calls.filter(([u]) => u === "/api/workbench/files/import"),
      ).toHaveLength(1);
    },
  );

  it("预览阻断冲突按组持久提示，正式导入展示进度弹窗并在失败后保留重试入口", async () => {
    const conflict = new DesktopApiError({
      code: "request.validation_failed",
      details: {
        conflicts: [
          { conflict: "options.rpy", files: ["A/options.rpy", "B/options.rpy"] },
          { conflict: "demo", files: ["demo.zip", "C:/games/demo"] },
        ],
      },
    });
    const push_toast = vi.fn();
    const get = await mount_hook({ push_toast });

    // 1. 预览冲突持久提示
    api_fetch_mock.mockRejectedValueOnce(conflict);
    await act(async () =>
      get().flow.request_add_files_from_paths(["A/options.rpy", "B/options.rpy"]),
    );
    expect(error_toast).toHaveBeenCalledExactlyOnceWith(
      "app.feedback.operation_failed",
      "options.rpy\n- A/options.rpy\n- B/options.rpy\n\ndemo\n- demo.zip\n- C:/games/demo",
      { id: "workbench-import-conflict", persistent: true },
    );

    // 2. 重选合法文件 -> 提交展示 modal 进度，失败保留弹窗可重试，重试成功只提示一次
    error_toast.mockClear();
    const fail_defer = Promise.withResolvers<ProjectWriteResultPayload>();
    api_fetch_mock
      .mockResolvedValueOnce({
        files_revision: 1,
        files: [{ source_path: "C:/source/clean.txt", file_path: "clean.txt", conflict: false }],
      })
      .mockReturnValueOnce(fail_defer.promise)
      .mockResolvedValueOnce({ accepted: true, changes: [] });

    await act(async () => get().flow.request_add_files_from_paths(["C:/source/clean.txt"]));
    let first_submit!: Promise<boolean>;
    await act(async () => {
      first_submit = get().flow.confirm_dialog();
    });
    expect(get().dialog_state.submitting).toBe(true);
    expect(read_progress_toast()).toMatchObject({ presentation: "modal" });

    await act(async () => {
      fail_defer.reject(new DesktopApiError({ code: "file.parse_failed" }));
      await first_submit;
    });
    expect(read_progress_toast()).toBeNull();
    expect(get().dialog_state).toMatchObject({ kind: "inherit-import-files", submitting: false });
    expect(error_toast).toHaveBeenCalledTimes(1);

    await act(async () => get().flow.confirm_dialog());
    expect(get().dialog_state.kind).toBeNull();
    expect(push_toast).toHaveBeenCalledExactlyOnceWith("success", "app.feedback.operation_success");
  });

  it("临时工程最终确认后先转正，再用新 projectId 导入", async () => {
    api_fetch_mock
      .mockResolvedValueOnce({
        files_revision: 1,
        files: [{ source_path: "C:/source/new.txt", file_path: "new.txt", conflict: false }],
      })
      .mockResolvedValueOnce({ accepted: true, changes: [] });
    const save_temporary_project = vi.fn(async () => ({
      snapshot: { projectId: "saved-project" },
    }));
    const commit_started = vi.fn();
    const get = await mount_hook({
      temporary: true,
      save_temporary_project,
      commit_project_write: async ({ run }) => {
        commit_started();
        return { payload: await run(), write_result: { accepted: true, changes: [] } };
      },
    });

    await act(async () => get().flow.request_add_files_from_paths(["C:/source/new.txt"]));
    await act(async () => get().flow.confirm_dialog());

    expect(save_temporary_project).toHaveBeenCalledExactlyOnceWith({
      projectId: "project",
      anchor_paths: ["C:/source/new.txt"],
    });
    expect(save_temporary_project.mock.invocationCallOrder[0]).toBeLessThan(
      commit_started.mock.invocationCallOrder[0]!,
    );
    expect(api_fetch_mock).toHaveBeenLastCalledWith(
      "/api/workbench/files/import",
      expect.objectContaining({ projectId: "saved-project" }),
    );
  });
});
