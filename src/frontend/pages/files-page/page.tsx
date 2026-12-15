import { AppContentState } from "@frontend/widgets/app-content-state";
import { useModalProgressToast } from "@frontend/app/feedback/use-modal-progress-toast";
import { GodotPackOrderDialog } from "@frontend/features/godot-pack-order/godot-pack-order-dialog";
import { useEffect, useState, type JSX } from "react";
import { AppActionDialog, AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { useTranslationExport } from "@frontend/app/session/translation-export/translation-export-context";
import { useProjectTranslationStats } from "@frontend/app/session/project-translation-stats-context";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { useWorkbenchPageState } from "@frontend/pages/files-page/use-workbench-page-state";
import { WorkbenchCommandBar } from "@frontend/pages/files-page/components/workbench-command-bar";
import { WorkbenchDialogs } from "@frontend/pages/files-page/components/workbench-dialogs";
import { WorkbenchFileTable } from "@frontend/pages/files-page/components/workbench-file-table";
import { WorkbenchStatsSection } from "@frontend/pages/files-page/components/workbench-stats-section";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";
import { format_agent_reference } from "@shared/agent-reference";
import type { AppTableScrollTarget } from "@frontend/widgets/app-table/app-table-types";
import { FileDropZone } from "@frontend/widgets/file-drop-zone/file-drop-zone";
import "@frontend/pages/files-page/files-page.css";

/** 工作台持有启动选择，翻译执行与 AGENT 草稿交给现有会话入口。 */
export function FilesPage(): JSX.Element {
  const { t } = useI18n();
  const { navigate_to_agent, files_lookup_intent, clear_files_lookup_intent } = useAppNavigation();
  const batch_task = useBatchTaskSession();
  const translation_export = useTranslationExport();
  const workbench_state = useWorkbenchPageState();
  const translation_stats = useProjectTranslationStats();
  const { cache_status, entries, apply_table_selection } = workbench_state;
  useModalProgressToast(
    cache_status === "idle" || cache_status === "refreshing",
    t("app.feedback.loading"),
  );
  const [opened_scope, set_opened_scope] = useState<string | null>(null); // 启动选择随页面卸载或范围变化结束。
  const [scroll_to_row, set_scroll_to_row] = useState<AppTableScrollTarget>(); // 供引用跳转后将目标行滚入视野
  const [handled_lookup_intent, set_handled_lookup_intent] =
    useState<typeof files_lookup_intent>(null);
  const lookup_target_exists =
    files_lookup_intent !== null &&
    cache_status === "ready" &&
    entries.some((entry) => entry.file_path === files_lookup_intent.file_path);
  // 快照就绪后记录滚动目标，随后由 effect 消费定位意图并同步表格选区。
  if (
    files_lookup_intent !== null &&
    files_lookup_intent !== handled_lookup_intent &&
    cache_status === "ready"
  ) {
    set_handled_lookup_intent(files_lookup_intent);
    if (lookup_target_exists) {
      const { file_path } = files_lookup_intent;
      set_scroll_to_row((previous) => ({
        row_id: file_path,
        revision: (previous?.revision ?? 0) + 1,
      }));
    }
  }
  // 快照就绪后消费一次性文件定位意图，避免刷新期间误清或选错行。
  useEffect(() => {
    if (!files_lookup_intent || cache_status !== "ready") return;
    clear_files_lookup_intent();
    if (!lookup_target_exists) return;
    const { file_path } = files_lookup_intent;
    apply_table_selection({
      selected_row_ids: [file_path],
      active_row_id: file_path,
      anchor_row_id: file_path,
    });
  }, [
    files_lookup_intent,
    clear_files_lookup_intent,
    cache_status,
    lookup_target_exists,
    apply_table_selection,
  ]);

  const requires_agent = workbench_state.entries.some(
    (entry) => entry.file_type === "GENERIC" || entry.file_type === "IMAGE",
  );
  const can_start_translation =
    cache_status === "ready" &&
    !workbench_state.readonly &&
    !batch_task.translation_action_blocked &&
    (requires_agent || workbench_state.entries.some((entry) => entry.progress.total_items > 0));

  // 文件刷新、运行占用或工程切换后结束旧选择，避免沿用过期的文件判断。
  const start_dialog_scope = `${can_start_translation ? "1" : "0"}:${workbench_state.settled_project_path}`;
  if (opened_scope !== null && opened_scope !== start_dialog_scope) {
    set_opened_scope(null);
  }
  const start_dialog_open = opened_scope === start_dialog_scope && can_start_translation;

  const agent_action = {
    label: t("app.action.handle_with_agent"),
    onSelect: () => {
      set_opened_scope(null);
      // 复用首页任务建议，导航只预填草稿，由用户发送。
      navigate_to_agent({
        text: `${t("agent_page.empty.suggestions.translate_full_text")} ${format_agent_reference({ kind: "skill", name: "translation" })}`,
      });
    },
  };

  return (
    <div className="workbench-page page-shell page-shell--full">
      <WorkbenchStatsSection stats={translation_stats} />
      <FileDropZone
        label={t("app.drop.release")}
        disabled={!workbench_state.can_edit_files}
        on_paths_drop={(paths) => {
          void workbench_state.request_add_files_from_paths(paths);
        }}
        on_drop_issue={workbench_state.notify_add_file_drop_issue}
      >
        {cache_status === "error" ? (
          <AppContentState
            status="error"
            on_retry={() => void workbench_state.refresh_snapshot()}
          />
        ) : (
          <WorkbenchFileTable
            entries={workbench_state.entries}
            scroll_to_row={scroll_to_row}
            selected_entry_ids={workbench_state.selected_entry_ids}
            active_entry_id={workbench_state.active_entry_id}
            anchor_entry_id={workbench_state.anchor_entry_id}
            readonly={workbench_state.readonly}
            on_selection_change={workbench_state.apply_table_selection}
            on_rename={workbench_state.request_rename_file}
            on_reset={workbench_state.request_reset_file}
            on_reorder={workbench_state.request_reorder_entries}
          />
        )}
      </FileDropZone>
      <WorkbenchCommandBar
        can_start_translation={can_start_translation}
        on_request_start_translation={() => set_opened_scope(start_dialog_scope)}
        batch_task={batch_task}
        translation_stats={translation_stats}
        can_edit_files={workbench_state.can_edit_files}
        can_delete_selected_files={workbench_state.can_delete_selected_files}
        can_export_translation={translation_export.can_request_export}
        on_add_file={() => {
          void workbench_state.request_add_file();
        }}
        on_delete_selected={workbench_state.request_delete_selected_files}
        on_export_translation={translation_export.request_export}
      />
      {start_dialog_open ? (
        <AppActionDialog
          open
          description={t(
            requires_agent
              ? "workbench_page.dialog.start_translation.agent_required"
              : "workbench_page.dialog.start_translation.agent_recommended",
          )}
          primaryAction={
            requires_agent
              ? agent_action
              : {
                  label: t("workbench_page.dialog.start_translation.translate_directly"),
                  onSelect: () => {
                    set_opened_scope(null);
                    void batch_task.request_start_translation();
                  },
                }
          }
          secondaryAction={requires_agent ? undefined : agent_action}
          onClose={() => set_opened_scope(null)}
        />
      ) : null}
      <GodotPackOrderDialog {...workbench_state.godot_pack_order.dialog_props} />
      <AppConfirmDialog {...workbench_state.game_backup_confirm.dialog_props} />
      <WorkbenchDialogs
        dialog_state={workbench_state.dialog_state}
        entries={workbench_state.entries}
        on_confirm={() => {
          void workbench_state.confirm_dialog();
        }}
        on_rename={(new_file_path) => {
          void workbench_state.confirm_rename_file(new_file_path);
        }}
        on_secondary={() => {
          void workbench_state.secondary_dialog();
        }}
        on_close={workbench_state.close_dialog}
      />
    </div>
  );
}
