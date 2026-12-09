import { useProjectRuntimeSnapshot } from "@frontend/app/state/use-project-runtime";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import { useProjectLifecycle } from "@frontend/app/session/project-lifecycle/project-lifecycle-context";
import {
  push_error_toast,
  push_toast,
  run_modal_progress_toast,
} from "@frontend/app/feedback/desktop-toast";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useDesktopState, useProjectChangeSignal } from "@frontend/app/state/use-desktop-state";

import { is_runtime_busy } from "@frontend/app/state/runtime-activity-store";

import {
  create_workbench_delete_files_plan,
  create_workbench_rename_file_plan,
  create_workbench_reorder_plan,
  create_workbench_reset_file_plan,
  type WorkbenchCommandPlanningState,
  type WorkbenchCommandPlan,
} from "@shared/workbench/workbench-command-planner";
import type {
  ProjectWriteOperation,
  ProjectWriteResultPayload,
} from "@frontend/app/state/desktop-project-write";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  close_dialog_state,
  useWorkbenchImportFilesFlow,
} from "@frontend/pages/files-page/use-workbench-import-files-flow";
import type { ProjectDataSection, ProjectDataSectionRevisions } from "@shared/project-event";

import type { AppTableSelectionChange } from "@frontend/widgets/app-table/app-table-types";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import type { WorkbenchDialogState } from "@frontend/pages/files-page/types";
import type {
  WorkbenchFileEntry,
  WorkbenchSnapshot,
  WorkbenchQueryResponse,
} from "@shared/workbench/workbench-query";

const EMPTY_SNAPSHOT: WorkbenchSnapshot = {
  entries: [],
};

// 快照就绪和重新查询使用同一组工程修订。
const WORKBENCH_SECTIONS: ProjectDataSection[] = ["project", "files", "items"];
// 工作台文件写入由工作台页拥有业务动作名，desktop committer 只消费 operation。
const WORKBENCH_FILE_WRITE: ProjectWriteOperation = "workbench.file_write";

type WorkbenchAddFileDropIssue = "multiple" | "unavailable";

type WorkbenchSelectionState = {
  selected_entry_ids: string[];
  active_entry_id: string | null;
  anchor_entry_id: string | null;
};

/** 同时清空多选、活动行和范围选择锚点。 */
function create_empty_selection_state(): WorkbenchSelectionState {
  return {
    selected_entry_ids: [],
    active_entry_id: null,
    anchor_entry_id: null,
  };
}

/** 去重时保留首次出现顺序，避免改变表格范围选择语义。 */
function dedupe_workbench_entry_ids(entry_ids: string[]): string[] {
  return Array.from(new Set(entry_ids));
}

/** 有序选择相同才复用原状态，保留范围选择顺序。 */
function are_workbench_entry_ids_equal(
  left_entry_ids: string[],
  right_entry_ids: string[],
): boolean {
  if (left_entry_ids.length !== right_entry_ids.length) {
    return false;
  }

  return left_entry_ids.every((entry_id, index) => {
    return entry_id === right_entry_ids[index];
  });
}

/**
 * 快照变化后优先保留同一路径；文件被删时选中原索引附近的幸存项。
 */
function select_after_snapshot(
  previous_entries: WorkbenchFileEntry[],
  next_entries: WorkbenchFileEntry[],
  selected_file_path: string | null,
): string | null {
  if (next_entries.length === 0) {
    return null;
  }

  if (
    selected_file_path !== null &&
    next_entries.some((entry) => entry.file_path === selected_file_path)
  ) {
    return selected_file_path;
  }

  if (selected_file_path !== null) {
    const previous_index = previous_entries.findIndex(
      (entry) => entry.file_path === selected_file_path,
    );
    if (previous_index >= 0) {
      const safe_index = Math.min(previous_index, next_entries.length - 1);
      return next_entries[safe_index]?.file_path ?? null;
    }
  }

  return next_entries[0]?.file_path ?? null;
}

/**
 * 按当前快照裁掉已删除文件，并收窄活动行与范围选择锚点。
 */
function normalize_workbench_selection_state(
  selection_state: WorkbenchSelectionState,
  entries: WorkbenchFileEntry[],
): WorkbenchSelectionState {
  const visible_entry_id_set = new Set(entries.map((entry) => entry.file_path));
  const selected_entry_ids = dedupe_workbench_entry_ids(selection_state.selected_entry_ids).filter(
    (entry_id) => {
      return visible_entry_id_set.has(entry_id);
    },
  );
  const active_entry_id =
    selection_state.active_entry_id !== null &&
    visible_entry_id_set.has(selection_state.active_entry_id)
      ? selection_state.active_entry_id
      : null;
  const anchor_entry_id =
    selection_state.anchor_entry_id !== null &&
    visible_entry_id_set.has(selection_state.anchor_entry_id)
      ? selection_state.anchor_entry_id
      : null;

  return {
    selected_entry_ids,
    active_entry_id,
    anchor_entry_id,
  };
}

/**
 * 刷新后保留有效多选；全部失效时按旧活动位置恢复一个稳定单选。
 */
function resolve_workbench_selection_after_snapshot(args: {
  previous_entries: WorkbenchFileEntry[];
  next_entries: WorkbenchFileEntry[];
  previous_selection_state: WorkbenchSelectionState;
  preferred_active_entry_id: string | null;
}): WorkbenchSelectionState {
  const normalized_selection_state = normalize_workbench_selection_state(
    args.previous_selection_state,
    args.next_entries,
  );

  if (normalized_selection_state.selected_entry_ids.length > 0) {
    const active_entry_id =
      normalized_selection_state.active_entry_id ??
      normalized_selection_state.selected_entry_ids.at(-1) ??
      null;
    const anchor_entry_id =
      normalized_selection_state.anchor_entry_id ??
      normalized_selection_state.selected_entry_ids[0] ??
      active_entry_id;

    return {
      selected_entry_ids: normalized_selection_state.selected_entry_ids,
      active_entry_id,
      anchor_entry_id,
    };
  }

  const fallback_entry_id = select_after_snapshot(
    args.previous_entries,
    args.next_entries,
    args.preferred_active_entry_id ??
      args.previous_selection_state.active_entry_id ??
      args.previous_selection_state.selected_entry_ids.at(-1) ??
      null,
  );

  if (fallback_entry_id === null) {
    return create_empty_selection_state();
  }

  return {
    selected_entry_ids: [fallback_entry_id],
    active_entry_id: fallback_entry_id,
    anchor_entry_id: fallback_entry_id,
  };
}

export type UseWorkbenchPageStateResult = {
  godot_pack_order: ReturnType<typeof useWorkbenchImportFilesFlow>["godot_pack_order"];
  game_backup_confirm: ReturnType<typeof useWorkbenchImportFilesFlow>["game_backup_confirm"];
  cache_status: "idle" | "refreshing" | "ready" | "error";
  consumed_revisions: ProjectDataSectionRevisions;
  required_sections: ProjectDataSection[];
  settled_project_path: string;
  is_refreshing: boolean;
  file_op_running: boolean;
  entries: WorkbenchFileEntry[];
  selected_entry_ids: string[];
  active_entry_id: string | null;
  anchor_entry_id: string | null;
  readonly: boolean;
  can_edit_files: boolean;
  can_delete_selected_files: boolean;
  dialog_state: WorkbenchDialogState;
  refresh_snapshot: () => Promise<WorkbenchSnapshot>;
  apply_table_selection: (payload: AppTableSelectionChange) => void;
  request_add_file: () => Promise<void>;
  request_add_files_from_paths: (source_paths: string[]) => Promise<void>;
  notify_add_file_drop_issue: (issue: WorkbenchAddFileDropIssue) => void;
  request_rename_file: (entry_id: string) => void;
  request_reset_file: (entry_id: string) => void;
  request_delete_selected_files: () => void;
  request_reorder_entries: (ordered_entry_ids: string[]) => Promise<void>;
  confirm_dialog: () => Promise<void>;
  confirm_rename_file: (new_file_path: string) => Promise<void>;
  secondary_dialog: () => Promise<void>;
  close_dialog: () => void;
};

/** 文件页拥有项目文件查询、选择状态和文件写入交互。 */
export function useWorkbenchPageState(): UseWorkbenchPageStateResult {
  const api_fetch = useProjectFetch();
  const { t } = useI18n();

  const { project_snapshot, active_project, commit_project_write } = useDesktopState();
  const lifecycle = useProjectLifecycle();
  const project_change_signal = useProjectChangeSignal();
  const runtime_snapshot = useProjectRuntimeSnapshot();
  const cached = active_project?.pageSnapshots.get("files");
  const previous = cached?.data as WorkbenchQueryResponse | undefined;
  const project_path = project_snapshot.loaded ? project_snapshot.path : "";
  const workbench_change_seq = resolveProjectChangeSeqForSections(
    project_change_signal,
    WORKBENCH_SECTIONS,
  );
  const needs_initial_fetch = Boolean(
    project_path && (!cached || cached.seq !== workbench_change_seq),
  );
  const [snapshot, set_snapshot] = useState<WorkbenchSnapshot>(
    previous?.snapshot ?? EMPTY_SNAPSHOT,
  );
  const entries = snapshot.entries; // 文件列表直接消费页面快照，选择状态单独维护
  const [cache_status, set_cache_status] = useState<"idle" | "refreshing" | "ready" | "error">(
    previous ? "ready" : needs_initial_fetch ? "refreshing" : "idle",
  );
  const [consumed_revisions, set_consumed_revisions] = useState<ProjectDataSectionRevisions>(
    previous?.sectionRevisions ?? {},
  );
  const [settled_project_path, set_settled_project_path] = useState(previous?.projectPath ?? "");
  const [is_refreshing, set_is_refreshing] = useState(needs_initial_fetch);
  const [file_op_running, set_file_op_running] = useState(false);
  const [selection, set_selection] = useState(() =>
    resolve_workbench_selection_after_snapshot({
      previous_entries: [],
      next_entries: entries,
      previous_selection_state: create_empty_selection_state(),
      preferred_active_entry_id: null,
    }),
  );
  const { selected_entry_ids, active_entry_id, anchor_entry_id } = selection;
  const [dialog_state, set_dialog_state] = useState<WorkbenchDialogState>(close_dialog_state());
  const [is_write_running, set_is_write_running] = useState(false);
  const [prev_sync, set_prev_sync] = useState({
    path: project_path,
    store: active_project,
    seq: workbench_change_seq,
  });
  // 切换工程时重置选择或切回原工程缓存，分区推进时预先标记刷新态。
  if (
    prev_sync.path !== project_path ||
    prev_sync.store !== active_project ||
    prev_sync.seq !== workbench_change_seq
  ) {
    const changed_project = prev_sync.path !== project_path || prev_sync.store !== active_project;
    set_prev_sync({ path: project_path, store: active_project, seq: workbench_change_seq });
    if (changed_project) {
      const next_snapshot = previous?.snapshot ?? EMPTY_SNAPSHOT;
      set_snapshot(next_snapshot);
      set_file_op_running(false);
      set_selection(
        previous
          ? resolve_workbench_selection_after_snapshot({
              previous_entries: [],
              next_entries: next_snapshot.entries,
              previous_selection_state: create_empty_selection_state(),
              preferred_active_entry_id: null,
            })
          : create_empty_selection_state(),
      );
      set_dialog_state(close_dialog_state());
      set_consumed_revisions(previous?.sectionRevisions ?? {});
      set_settled_project_path(previous?.projectPath ?? "");
      set_cache_status(previous ? "ready" : needs_initial_fetch ? "refreshing" : "idle");
      set_is_refreshing(needs_initial_fetch);
    } else if (needs_initial_fetch) {
      set_is_refreshing(true);
      if (cache_status !== "ready") set_cache_status("refreshing");
    }
  }
  const refresh_generation_ref = useRef(0);
  const snapshot_ref = useRef(snapshot);
  const selection_state_ref = useRef(selection); // 查询回包可早于 React 再渲染，沿用最后一次选区操作。
  useLayoutEffect(() => {
    snapshot_ref.current = snapshot;
    selection_state_ref.current = selection;
  }, [snapshot, selection]);

  /** 同步更新事件处理器读到的选区与页面上的选区。 */
  const apply_selection_state = useCallback((next: WorkbenchSelectionState): void => {
    const current = selection_state_ref.current;
    if (
      current.active_entry_id === next.active_entry_id &&
      current.anchor_entry_id === next.anchor_entry_id &&
      are_workbench_entry_ids_equal(current.selected_entry_ids, next.selected_entry_ids)
    )
      return;
    selection_state_ref.current = next;
    set_selection(next);
  }, []);

  const get_workbench_planning_state = useCallback((): WorkbenchCommandPlanningState => {
    return {
      files: snapshot_ref.current.entries.map((entry) => ({
        file_path: entry.file_path,
      })),
      section_revisions: consumed_revisions,
    };
  }, [consumed_revisions]);

  const clear_workbench_snapshot_state = useCallback((): void => {
    refresh_generation_ref.current += 1;
    snapshot_ref.current = EMPTY_SNAPSHOT;
    set_snapshot(EMPTY_SNAPSHOT);
    set_file_op_running(false);
    apply_selection_state(create_empty_selection_state());
    set_dialog_state(close_dialog_state());
    set_is_refreshing(false);
    set_consumed_revisions({});
    set_settled_project_path("");
  }, [apply_selection_state]);

  /** 刷新文件事实后按旧相邻行位置恢复选择。 */
  const apply_refreshed_selection = useCallback(
    (next_snapshot: WorkbenchSnapshot, preferred_active_entry_id: string | null): void => {
      const previous_entries = snapshot_ref.current.entries;
      const previous_selection_state = selection_state_ref.current;
      apply_selection_state(
        resolve_workbench_selection_after_snapshot({
          previous_entries,
          next_entries: next_snapshot.entries,
          previous_selection_state,
          preferred_active_entry_id,
        }),
      );
    },
    [apply_selection_state],
  );

  /** 拉取最新文件快照并写回缓存与页面状态，不在此处同步置位刷新态。 */
  const run_snapshot_request = useCallback(
    async (
      request_id: number,
      preferred_active_entry_id: string | null,
      on_error: (error: unknown) => void,
    ): Promise<WorkbenchSnapshot> => {
      try {
        const response = await api_fetch<WorkbenchQueryResponse>("/api/workbench/snapshot", {});
        const next_snapshot = response.snapshot;

        if (request_id !== refresh_generation_ref.current) {
          return next_snapshot;
        }

        active_project?.pageSnapshots.set("files", { seq: workbench_change_seq, data: response });
        apply_refreshed_selection(next_snapshot, preferred_active_entry_id);
        snapshot_ref.current = next_snapshot;
        set_snapshot(next_snapshot);
        set_file_op_running(false);
        set_cache_status("ready");
        set_consumed_revisions(response.sectionRevisions);
        set_settled_project_path(response.projectPath);
        set_is_refreshing(false);
        return next_snapshot;
      } catch (error) {
        if (request_id !== refresh_generation_ref.current) {
          return EMPTY_SNAPSHOT;
        }

        set_cache_status(snapshot_ref.current !== EMPTY_SNAPSHOT ? "ready" : "error");
        set_file_op_running(false);
        set_settled_project_path(project_path);
        set_is_refreshing(false);
        on_error(error);
        return snapshot_ref.current;
      }
    },
    [active_project, api_fetch, apply_refreshed_selection, project_path, workbench_change_seq],
  );

  const refresh_snapshot = useCallback(
    async (preferred_active_entry_id: string | null = null): Promise<WorkbenchSnapshot> => {
      if (!project_snapshot.loaded) {
        clear_workbench_snapshot_state();
        set_cache_status("idle");
        return EMPTY_SNAPSHOT;
      }

      const request_id = ++refresh_generation_ref.current;
      set_is_refreshing(true);
      set_cache_status((status) => (status === "ready" ? status : "refreshing"));
      return await run_snapshot_request(request_id, preferred_active_entry_id, (error) => {
        push_error_toast(t("app.feedback.refresh_failed"), error);
      });
    },
    [clear_workbench_snapshot_state, project_snapshot.loaded, run_snapshot_request, t],
  );

  const notify_refresh_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.refresh_failed"), error);
  });

  useEffect(() => {
    const current_cached = active_project?.pageSnapshots.get("files");
    if (project_path && (!current_cached || current_cached.seq !== workbench_change_seq)) {
      const request_id = ++refresh_generation_ref.current;
      void run_snapshot_request(request_id, null, (error) => notify_refresh_failed(error));
    }
    return () => {
      refresh_generation_ref.current++; // 离页或分区推进时，迟到回包不能写回旧列表。
    };
  }, [active_project, project_path, run_snapshot_request, workbench_change_seq]);

  const readonly =
    !project_snapshot.loaded ||
    is_runtime_busy(runtime_snapshot) ||
    file_op_running ||
    is_write_running;
  const can_edit_files = !readonly;
  const can_delete_selected_files =
    can_edit_files &&
    selected_entry_ids.some((entry_id) => entries.some((entry) => entry.file_path === entry_id));

  const set_dialog_submitting = useCallback((next_submitting: boolean): void => {
    set_dialog_state((previous_state) => {
      if (previous_state.kind === null) {
        return previous_state;
      }

      return {
        ...previous_state,
        submitting: next_submitting,
      };
    });
  }, []);

  const run_project_file_write = useCallback(
    async (
      plan: WorkbenchCommandPlan,
      request: (body: Record<string, unknown>) => Promise<ProjectWriteResultPayload>,
    ): Promise<ProjectWriteResultPayload> => {
      set_is_write_running(true);
      set_file_op_running(true);

      try {
        const { payload } = await commit_project_write({
          operation: WORKBENCH_FILE_WRITE,
          run: async () => {
            return await request(plan.requestBody);
          },
        });
        await refresh_snapshot();
        return payload;
      } catch (error) {
        set_file_op_running(false);
        throw error;
      } finally {
        set_is_write_running(false);
      }
    },
    [commit_project_write, refresh_snapshot],
  );

  const import_files_flow = useWorkbenchImportFilesFlow({
    readonly,
    project: active_project?.snapshot,
    dialog_state,
    get_planning_state: get_workbench_planning_state,
    run_modal_progress_toast,
    run_project_file_write,
    commit_project_write,
    save_temporary_project: lifecycle.save_temporary_project,
    set_dialog_state: set_dialog_state,
    set_dialog_submitting,
    push_toast,
    t,
  });

  const apply_table_selection = useCallback(
    (payload: AppTableSelectionChange): void => {
      apply_selection_state({
        selected_entry_ids: payload.selected_row_ids,
        active_entry_id: payload.active_row_id,
        anchor_entry_id: payload.anchor_row_id,
      });
    },
    [apply_selection_state],
  );

  const request_delete_entries = useCallback(
    (entry_ids: string[]): void => {
      if (!can_edit_files) {
        return;
      }

      const visible_entry_id_set = new Set(entries.map((entry) => entry.file_path));
      const file_paths = dedupe_workbench_entry_ids(entry_ids).filter((entry_id) => {
        return visible_entry_id_set.has(entry_id);
      });

      if (file_paths.length === 0) {
        return;
      }

      set_dialog_state({
        kind: "delete-file",
        file_paths,
        pending_path: null,
        submitting: false,
      });
    },
    [can_edit_files, entries],
  );

  const request_add_files_from_paths = import_files_flow.request_add_files_from_paths;

  /** 文件选择与拖入共用导入流程。 */
  async function request_add_file(): Promise<void> {
    if (readonly) {
      return;
    }

    const result = await window.desktopApp.pickSourceFilePaths();
    if (result.canceled || result.paths.length === 0) {
      return;
    }
    await request_add_files_from_paths(result.paths);
  }

  /** 将拖入文件的问题映射为可见提示。 */
  function notify_add_file_drop_issue(issue: WorkbenchAddFileDropIssue): void {
    push_toast(
      "warning",
      issue === "multiple" ? t("app.drop.multiple_unavailable") : t("app.drop.unavailable"),
    );
  }

  /** 冻结待改名文件，新名称由改名弹窗校验后提交。 */
  function request_rename_file(entry_id: string): void {
    set_dialog_state({
      kind: "rename-file",
      file_paths: [entry_id],
      pending_path: null,
      submitting: false,
    });
  }

  /** 提交改名，失败保留弹窗供修改或重试。 */
  async function confirm_rename_file(new_file_path: string): Promise<void> {
    const file_path = dialog_state.file_paths[0];
    if (dialog_state.kind !== "rename-file" || dialog_state.submitting || file_path === undefined) {
      return;
    }

    set_dialog_submitting(true);
    try {
      const rename_plan = create_workbench_rename_file_plan({
        state: get_workbench_planning_state(),
        file_path,
        new_file_path,
      });
      await run_project_file_write(rename_plan, async (body) => {
        return await api_fetch<ProjectWriteResultPayload>("/api/workbench/file/rename", body);
      });
      set_dialog_state(close_dialog_state());
    } catch (error) {
      if (
        error instanceof DesktopApiError &&
        error.code === "request.validation_failed" &&
        Array.isArray(error.details.conflicts)
      )
        push_toast("warning", t("workbench_page.dialog.rename.exists"));
      else push_error_toast(t("app.feedback.operation_failed"), error);
      set_dialog_submitting(false);
    }
  }

  /** 冻结待重置文件，交由确认入口提交。 */
  function request_reset_file(entry_id: string): void {
    set_dialog_state({
      kind: "reset-file",
      file_paths: [entry_id],
      pending_path: null,
      submitting: false,
    });
  }

  /** 删除动作读取最新选择，只提交仍可见的文件。 */
  function request_delete_selected_files(): void {
    request_delete_entries(selection_state_ref.current.selected_entry_ids);
  }

  const request_reorder_entries = useCallback(
    async (ordered_entry_ids: string[]): Promise<void> => {
      if (readonly) {
        return;
      }

      if (ordered_entry_ids.length !== entries.length) {
        return;
      }
      if (new Set(ordered_entry_ids).size !== ordered_entry_ids.length) {
        return;
      }

      try {
        const reorder_plan = create_workbench_reorder_plan({
          state: get_workbench_planning_state(),
          ordered_file_paths: ordered_entry_ids,
        });
        await run_project_file_write(reorder_plan, async (body) => {
          return await api_fetch<ProjectWriteResultPayload>("/api/workbench/files/reorder", body);
        });
      } catch (error) {
        push_error_toast(t("app.feedback.save_failed"), error);
      }
    },
    [api_fetch, entries.length, get_workbench_planning_state, readonly, run_project_file_write, t],
  );

  /** 统一提交当前确认动作，失败保留弹窗供重试。 */
  async function confirm_dialog(): Promise<void> {
    const current_dialog_state = dialog_state;
    if (current_dialog_state.kind === null || current_dialog_state.submitting) {
      return;
    }

    if (await import_files_flow.confirm_dialog()) {
      return;
    }

    const file_path = current_dialog_state.file_paths[0] ?? null;
    set_dialog_submitting(true);
    try {
      if (current_dialog_state.kind === "reset-file") {
        if (file_path === null) {
          set_dialog_submitting(false);
          return;
        }

        const reset_plan = create_workbench_reset_file_plan({
          state: get_workbench_planning_state(),
          file_path,
        });
        await run_project_file_write(reset_plan, async (body) => {
          return await api_fetch<ProjectWriteResultPayload>("/api/workbench/file/reset", body);
        });
        push_toast("success", t("app.feedback.operation_success"));
        set_dialog_state(close_dialog_state());
        return;
      }

      if (current_dialog_state.kind === "delete-file") {
        if (current_dialog_state.file_paths.length === 0) {
          set_dialog_submitting(false);
          return;
        }

        const delete_plan = create_workbench_delete_files_plan({
          state: get_workbench_planning_state(),
          file_paths: current_dialog_state.file_paths,
        });
        await run_project_file_write(delete_plan, async (body) => {
          return await api_fetch<ProjectWriteResultPayload>("/api/workbench/file/delete", body);
        });

        set_dialog_state(close_dialog_state());
        return;
      }
    } catch (error) {
      push_error_toast(t("app.feedback.operation_failed"), error);
      set_dialog_submitting(false);
    }
  }

  /** 页面确认回调只表达完成，导入流程自行消费其布尔处理结果。 */
  async function secondary_dialog(): Promise<void> {
    await import_files_flow.secondary_dialog();
  }

  /** 导入流程优先消费关闭动作，提交期间保留弹窗。 */
  function close_dialog(): void {
    if (import_files_flow.close_dialog()) {
      return;
    }

    if (dialog_state.submitting) {
      return;
    }

    set_dialog_state(close_dialog_state());
  }

  return {
    godot_pack_order: import_files_flow.godot_pack_order,
    game_backup_confirm: import_files_flow.game_backup_confirm,
    cache_status,
    consumed_revisions,
    required_sections: WORKBENCH_SECTIONS,
    settled_project_path,
    is_refreshing,
    file_op_running,
    entries,
    selected_entry_ids,
    active_entry_id,
    anchor_entry_id,
    readonly,
    can_edit_files,
    can_delete_selected_files,
    dialog_state,
    refresh_snapshot,
    apply_table_selection,
    request_add_file,
    request_add_files_from_paths,
    notify_add_file_drop_issue,
    request_rename_file,
    request_reset_file,
    request_delete_selected_files,
    request_reorder_entries,
    confirm_dialog,
    confirm_rename_file,
    secondary_dialog,
    close_dialog,
  };
}
