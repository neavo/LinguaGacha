import { GODOT_PACK_ORDER_REFRESH_ACTION } from "@shared/godot";
import type { GodotPackOrder } from "@shared/godot";
import type { ImportInheritanceMode } from "@shared/translation-inheritance";
import { useGodotPackOrder } from "@frontend/features/godot-pack-order/use-godot-pack-order";
import { useGameBackupConfirm } from "@frontend/features/game-backup-confirm/use-game-backup-confirm";
import { dismiss_toast, push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";

import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import { createProjectFetch } from "@frontend/app/desktop/scoped-api";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import type {
  ProjectWriteCommitter,
  ProjectWriteResultPayload,
} from "@frontend/app/state/desktop-project-write";
import type { LocaleKey } from "@frontend/app/locale/locale-context";
import { normalize_source_paths } from "@frontend/app/desktop/source-paths";
import {
  create_workbench_import_files_plan,
  type WorkbenchFileConflictAction,
  type WorkbenchImportFilesPreview,
  type WorkbenchCommandPlanningState,
  type WorkbenchCommandPlan,
} from "@shared/workbench/workbench-command-planner";
import type { WorkbenchDialogState } from "@frontend/pages/files-page/types";

type PendingImportFilesRequest = {
  godot_pack_orders: readonly GodotPackOrder[];
  preview: WorkbenchImportFilesPreview; // 后端拥有目标名称、冲突分类和修订。
  conflict_action: WorkbenchFileConflictAction;
  source_paths: string[];
};

type WorkbenchImportFlowToastKind = "info" | "success" | "warning";
/** 导入流程只消费转正判断和请求寻址所需的工程身份。 */
type WorkbenchImportProject = Readonly<{
  projectId: string;
  path: string;
  temporary: boolean;
}>;

type WorkbenchImportFilesFlowOptions = {
  readonly: boolean;
  project: WorkbenchImportProject | undefined;
  dialog_state: WorkbenchDialogState;
  get_planning_state: () => WorkbenchCommandPlanningState;
  run_modal_progress_toast: <T>(args: {
    message: string;
    task: () => Promise<T>;
    timeout_ms?: number;
  }) => Promise<T>;
  run_project_file_write: (
    plan: WorkbenchCommandPlan,
    request: (body: Record<string, unknown>) => Promise<ProjectWriteResultPayload>,
  ) => Promise<ProjectWriteResultPayload>;
  commit_project_write: ProjectWriteCommitter;
  save_temporary_project: (options: {
    projectId: string;
    anchor_paths: readonly string[];
  }) => Promise<{ snapshot: Readonly<{ projectId: string }> } | null>;
  set_dialog_state: Dispatch<SetStateAction<WorkbenchDialogState>>;
  set_dialog_submitting: (next_submitting: boolean) => void;
  push_toast: (kind: WorkbenchImportFlowToastKind, message: string) => unknown;
  t: (key: LocaleKey, params?: Record<string, string>) => string;
};

export type WorkbenchImportFilesFlow = {
  godot_pack_order: ReturnType<typeof useGodotPackOrder>;
  game_backup_confirm: ReturnType<typeof useGameBackupConfirm>;
  request_add_files_from_paths: (source_paths: string[]) => Promise<void>;
  confirm_dialog: () => Promise<boolean>;
  secondary_dialog: () => Promise<boolean>;
  close_dialog: () => boolean;
};

const IMPORT_CONFLICT_TOAST_ID = "workbench-import-conflict";

/** 阻断型路径冲突按规范冲突点分组并逐行展开参与文件，便于窄窗口下阅读与复制。 */
function format_import_path_conflicts(error: unknown): string | null {
  if (!(error instanceof DesktopApiError) || error.code !== "request.validation_failed")
    return null;
  const raw = error.details["conflicts"];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const groups: string[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const conflict = item["conflict"];
    const files = item["files"];
    if (
      typeof conflict !== "string" ||
      !Array.isArray(files) ||
      files.some((file) => typeof file !== "string")
    )
      return null;
    groups.push([conflict, ...files.map((file) => `- ${file}`)].join("\n"));
  }
  return groups.join("\n\n");
}

/** 路径冲突需要时间核对明细，使用可手动关闭的持续通知；其余失败沿用普通错误通知。 */
function notify_import_error(title: string, error: unknown): void {
  const conflicts = format_import_path_conflicts(error);
  if (conflicts !== null) {
    push_error_toast(title, conflicts, { id: IMPORT_CONFLICT_TOAST_ID, persistent: true });
    return;
  }
  push_error_toast(title, error);
}

/**
 * 构建关闭态工作台对话框，供导入流程和主工作台 Hook 共用同一空值形状。
 */
export function close_dialog_state(): WorkbenchDialogState {
  return {
    kind: null,
    file_paths: [],
    pending_path: null,
    submitting: false,
  };
}

/**
 * 工作台导入文件流程集中管理导入预览、冲突确认、继承确认和最终提交。
 */
export function useWorkbenchImportFilesFlow(
  options: WorkbenchImportFilesFlowOptions,
): WorkbenchImportFilesFlow {
  const api_fetch = useProjectFetch();
  const godot_pack_order = useGodotPackOrder();
  const game_backup_confirm = useGameBackupConfirm();
  const { finish: finish_godot_pack_order, request_order: request_godot_pack_order } =
    godot_pack_order;
  const { finish: finish_game_backup_confirm, request_confirm: request_game_backup_confirm } =
    game_backup_confirm;
  const project_path = options.project?.path;
  const [pending_import_files_request, set_pending_import_files_request] =
    useState<PendingImportFilesRequest | null>(null);
  const [prev_project_path, set_prev_project_path] = useState(project_path);
  if (project_path !== prev_project_path) {
    set_prev_project_path(project_path);
    set_pending_import_files_request(null);
  }
  useEffect(() => {
    dismiss_toast(IMPORT_CONFLICT_TOAST_ID);
    finish_game_backup_confirm(false);
    finish_godot_pack_order(null);
  }, [project_path, finish_game_backup_confirm, finish_godot_pack_order]);

  /**
   * 打开译文继承确认对话框，按冲突策略筛出本次真正会导入的文件。
   */
  const open_import_inheritance_dialog = useCallback(
    (
      pending_request: PendingImportFilesRequest,
      conflict_action: WorkbenchFileConflictAction,
    ): void => {
      // 跳过策略只继承新文件；替换策略需要同时展示新增文件和即将重建的同名文件。
      const files_to_import = pending_request.preview.files.filter(
        (file) => conflict_action === "replace" || !file.conflict,
      );
      if (files_to_import.length === 0) {
        set_pending_import_files_request(null);
        options.set_dialog_state(close_dialog_state());
        return;
      }

      set_pending_import_files_request({
        ...pending_request,
        conflict_action,
      });
      options.set_dialog_state({
        kind: "inherit-import-files",
        file_paths: files_to_import.map((file) => file.file_path),
        pending_path: files_to_import[0]?.source_path ?? null,
        submitting: false,
      });
    },
    [options],
  );

  /**
   * 发现用户选择的源路径，按冲突情况进入策略确认或继承确认。
   */
  const request_add_files_from_paths = useCallback(
    async (source_paths: string[]): Promise<void> => {
      if (options.readonly) {
        return;
      }

      // 准备接管流程时退出旧确认并清除上次冲突提示，空结果或异常都不能留下失效请求。
      dismiss_toast(IMPORT_CONFLICT_TOAST_ID);
      set_pending_import_files_request(null);
      options.set_dialog_state(close_dialog_state());
      const normalized_source_paths = normalize_source_paths(source_paths);
      if (normalized_source_paths.length === 0) {
        push_error_toast(
          options.t("app.feedback.operation_failed"),
          options.t("workbench_page.feedback.no_valid_file"),
        );
        return;
      }

      const import_preview = await options
        .run_modal_progress_toast({
          message: options.t("app.feedback.operation_running"),
          task: () =>
            api_fetch<WorkbenchImportFilesPreview>("/api/workbench/files/preview", {
              source_paths: normalized_source_paths,
            }),
        })
        .catch((error: unknown) => {
          notify_import_error(options.t("app.feedback.operation_failed"), error);
          return null;
        });
      if (import_preview === null) return;
      if (import_preview.files.length === 0) {
        push_error_toast(
          options.t("app.feedback.operation_failed"),
          options.t("workbench_page.feedback.no_valid_file"),
        );
        return;
      }

      if (!(await request_game_backup_confirm(import_preview.contains_game))) return;
      const godot_pack_orders = await request_godot_pack_order(import_preview.godot_packs);
      if (godot_pack_orders === null) return;
      const pending_request: PendingImportFilesRequest = {
        godot_pack_orders,
        preview: import_preview,
        conflict_action: "skip",
        source_paths: normalized_source_paths,
      };
      const conflicts = import_preview.files.filter((file) => file.conflict);
      if (conflicts.length > 0) {
        set_pending_import_files_request(pending_request);
        options.set_dialog_state({
          kind: "confirm-import-files",
          file_paths: conflicts.map((file) => file.file_path),
          pending_path: conflicts[0]!.source_path,
          submitting: false,
        });
        return;
      }

      open_import_inheritance_dialog(pending_request, "skip");
    },
    [
      api_fetch,
      open_import_inheritance_dialog,
      options,
      request_game_backup_confirm,
      request_godot_pack_order,
    ],
  );

  /**
   * 提交用户选择，服务端报告修订冲突时重新预览。
   */
  const execute_import_files_request = useCallback(
    async (
      pending_request: PendingImportFilesRequest,
      inheritance_mode: ImportInheritanceMode,
    ): Promise<void> => {
      // 文件修订固定名称归属，条目修订仍取提交时的最新快照。
      const state = options.get_planning_state();
      const conflict_action = pending_request.conflict_action;
      const import_plan = create_workbench_import_files_plan({
        state,
        preview: pending_request.preview,
        conflict_action,
        inheritance_mode,
      });
      const selected_paths = new Set(
        pending_request.preview.files
          .filter((file) => conflict_action === "replace" || !file.conflict)
          .flatMap((file) => {
            const value = file.source_path.replaceAll("\\", "/").toLowerCase();
            return [value, value.replace(/\/[^/]+\.exe$/iu, "")];
          }),
      );
      const godot_pack_orders = pending_request.godot_pack_orders.filter((game) =>
        selected_paths.has(game.game_root.replaceAll("\\", "/").toLowerCase()),
      );
      try {
        const committed = await options.run_modal_progress_toast({
          message: options.t("app.feedback.operation_running"),
          task: async () => {
            const request_body = {
              ...import_plan.requestBody,
              source_paths: pending_request.source_paths,
              ...(godot_pack_orders.length ? { godot_pack_orders } : {}),
            };
            if (options.project?.temporary) {
              const saved_project = await options.save_temporary_project({
                projectId: options.project.projectId,
                anchor_paths: pending_request.source_paths,
              });
              if (saved_project === null) return false;
              const request = createProjectFetch(saved_project.snapshot.projectId);
              await options.commit_project_write({
                operation: "workbench.file_write",
                run: () =>
                  request<ProjectWriteResultPayload>("/api/workbench/files/import", request_body),
              });
              return true;
            }
            await options.run_project_file_write(import_plan, () =>
              api_fetch<ProjectWriteResultPayload>("/api/workbench/files/import", request_body),
            );
            return true;
          },
        });
        if (!committed) {
          options.set_dialog_submitting(false);
          return;
        }
      } catch (error) {
        if (options.project?.temporary) throw error;
        if (
          !(error instanceof DesktopApiError) ||
          (error.code !== "data.revision_conflict" &&
            error.details.action !== GODOT_PACK_ORDER_REFRESH_ACTION)
        )
          throw error;
        await request_add_files_from_paths(pending_request.source_paths);
        return;
      }
      options.push_toast("success", options.t("app.feedback.operation_success"));
      if (options.project?.temporary) return;
      set_pending_import_files_request(null);
      options.set_dialog_state(close_dialog_state());
    },
    [api_fetch, options, request_add_files_from_paths],
  );

  /** 两类按钮共享提交与错误处理，阶段只决定用户选择。 */
  const handle_dialog = useCallback(
    async (primary: boolean): Promise<boolean> => {
      const { kind, submitting } = options.dialog_state;
      if (kind !== "confirm-import-files" && kind !== "inherit-import-files") return false;
      if (submitting) return true;
      const pending = pending_import_files_request;
      if (pending === null) {
        options.set_dialog_state(close_dialog_state());
        return true;
      }
      options.set_dialog_submitting(true);
      try {
        if (
          (options.get_planning_state().section_revisions.files ?? 0) !==
          pending.preview.files_revision
        ) {
          await request_add_files_from_paths(pending.source_paths);
        } else if (kind === "confirm-import-files") {
          open_import_inheritance_dialog(pending, primary ? "replace" : "skip");
        } else {
          await execute_import_files_request(pending, primary ? "inherit" : "none");
        }
      } catch (error) {
        notify_import_error(options.t("app.feedback.operation_failed"), error);
        options.set_dialog_submitting(false);
      }
      return true;
    },
    [
      execute_import_files_request,
      open_import_inheritance_dialog,
      options,
      pending_import_files_request,
      request_add_files_from_paths,
    ],
  );
  const confirm_dialog = useCallback(() => handle_dialog(true), [handle_dialog]); // 主按钮选择替换或继承。
  const secondary_dialog = useCallback(() => handle_dialog(false), [handle_dialog]); // 次按钮选择跳过或不继承。

  /**
   * 关闭导入相关对话并丢弃待提交请求，提交中则只消费关闭事件。
   */
  const close_dialog = useCallback((): boolean => {
    if (
      options.dialog_state.kind !== "confirm-import-files" &&
      options.dialog_state.kind !== "inherit-import-files"
    ) {
      return false;
    }
    if (options.dialog_state.submitting) {
      return true;
    }

    set_pending_import_files_request(null);
    options.set_dialog_state(close_dialog_state());
    return true;
  }, [options]);

  return {
    godot_pack_order,
    game_backup_confirm,
    request_add_files_from_paths,
    confirm_dialog,
    secondary_dialog,
    close_dialog,
  };
}
