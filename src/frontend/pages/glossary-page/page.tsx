import type { JSX } from "react";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { useModalProgressToast } from "@frontend/app/feedback/use-modal-progress-toast";
import "@frontend/pages/glossary-page/glossary-page.css";
import { push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import { GlossaryCommandBar } from "@frontend/pages/glossary-page/components/glossary-command-bar";
import { QualityRuleConfirmDialog } from "@frontend/features/quality-rule-editor/quality-rule-confirm-dialog";
import { GlossaryEditDialog } from "@frontend/pages/glossary-page/components/glossary-edit-dialog";
import { PresetNameDialog } from "@frontend/features/preset-editor/preset-name-dialog";
import type { GlossaryFilterScope } from "@frontend/pages/glossary-page/types";
import { GlossaryTable } from "@frontend/pages/glossary-page/components/glossary-table";
import { QualityRuleDuplicateConfirmDialog } from "@frontend/features/quality-rule-editor/quality-rule-duplicate-confirm-dialog";
import { useGlossaryPageState } from "@frontend/pages/glossary-page/use-glossary-page-state";
import { FileDropZone } from "@frontend/widgets/file-drop-zone/file-drop-zone";
import { SearchBar, type SearchBarScopeOption } from "@frontend/widgets/search-bar/search-bar";

const GLOSSARY_SCOPE_LABEL_KEY_BY_SCOPE = {
  all: "quality_rule_editor.filter.scope.all",
  src: "quality_rule_editor.fields.source",
  dst: "glossary_page.fields.translation",
  info: "glossary_page.fields.info",
} satisfies Record<GlossaryFilterScope, LocaleKey>;

const GLOSSARY_FILTER_SCOPES: GlossaryFilterScope[] = ["all", "src", "dst", "info"];
/** 组装术语表的查询状态、列表与编辑操作。 */
export function GlossaryPage(): JSX.Element {
  const { t } = useI18n();

  const glossary_page_state = useGlossaryPageState();
  const is_initial_loading =
    glossary_page_state.quality_status === "idle" ||
    glossary_page_state.quality_status === "loading";
  useModalProgressToast(is_initial_loading, t("app.feedback.loading"));
  const regex_state_label = glossary_page_state.table.filter_state.is_regex
    ? t("app.state.enabled")
    : t("app.state.disabled");
  const scope_button_label =
    glossary_page_state.table.filter_state.scope === "all"
      ? t("quality_rule_editor.filter.scope.label")
      : t(GLOSSARY_SCOPE_LABEL_KEY_BY_SCOPE[glossary_page_state.table.filter_state.scope]);
  const scope_state_label = t(
    GLOSSARY_SCOPE_LABEL_KEY_BY_SCOPE[glossary_page_state.table.filter_state.scope],
  );
  const scope_tooltip = t("app.tooltip.value", {
    TITLE: t("quality_rule_editor.filter.scope.tooltip_label"),
    VALUE: scope_state_label,
  });
  const regex_tooltip = t("app.tooltip.value", {
    TITLE: t("quality_rule_editor.filter.regex_tooltip_label"),
    VALUE: regex_state_label,
  });
  const glossary_scope_options: SearchBarScopeOption<GlossaryFilterScope>[] =
    GLOSSARY_FILTER_SCOPES.map((scope) => {
      return {
        value: scope,
        label: t(GLOSSARY_SCOPE_LABEL_KEY_BY_SCOPE[scope]),
      };
    });

  return (
    <div className="glossary-page page-shell page-shell--full" aria-busy={is_initial_loading}>
      <SearchBar
        variant="filter"
        keyword={glossary_page_state.table.filter_state.keyword}
        placeholder={t("quality_rule_editor.filter.placeholder")}
        clear_label={t("quality_rule_editor.filter.clear")}
        invalid_message={glossary_page_state.table.invalid_filter_message}
        on_keyword_change={glossary_page_state.table.update_filter_keyword}
        scope={{
          value: glossary_page_state.table.filter_state.scope,
          button_label: scope_button_label,
          tooltip: scope_tooltip,
          options: glossary_scope_options,
          on_change: glossary_page_state.table.update_filter_scope,
        }}
        regex={{
          value: glossary_page_state.table.filter_state.is_regex,
          label: t("quality_rule_editor.filter.regex"),
          tooltip: regex_tooltip,
          on_change: glossary_page_state.table.update_filter_regex,
        }}
      />
      <div className="glossary-page__table-host">
        {glossary_page_state.quality_status === "error" ? (
          <AppContentState
            status="error"
            on_retry={glossary_page_state.reload_quality_rule_snapshot}
          />
        ) : (
          <FileDropZone
            label={t("app.drop.release")}
            disabled={glossary_page_state.readonly}
            on_path_drop={(path) => {
              void glossary_page_state.editing.import_entries_from_path(path);
            }}
            on_drop_issue={(issue) => {
              push_toast(
                "warning",
                issue === "multiple"
                  ? t("app.drop.multiple_unavailable")
                  : t("app.drop.unavailable"),
              );
            }}
          >
            <GlossaryTable
              entries={glossary_page_state.table.filtered_entries}
              sort_state={glossary_page_state.table.sort_state}
              readonly={glossary_page_state.readonly}
              reorder_disabled={glossary_page_state.table.reorder_disabled}
              hit_sort_available={glossary_page_state.hit_sort_available}
              selected_entry_ids={glossary_page_state.table.selected_entry_ids}
              active_entry_id={glossary_page_state.table.active_entry_id}
              anchor_entry_id={glossary_page_state.table.selection_anchor_entry_id}
              restore_scroll_entry_id={glossary_page_state.table.restore_scroll_entry_id}
              hit_badge_by_entry_id={glossary_page_state.hit_badge_by_entry_id}
              on_sort_change={glossary_page_state.table.apply_table_sort_state}
              on_selection_change={glossary_page_state.table.apply_table_selection}
              on_open_edit={glossary_page_state.editing.open_edit_dialog}
              on_toggle_case_sensitive={glossary_page_state.toggle_case_sensitive_for_selected}
              on_reorder={glossary_page_state.editing.reorder_entries}
              on_query_entry_source={glossary_page_state.query_entry_source_from_hit}
              on_search_entry_relations={glossary_page_state.search_entry_relations_from_hit}
            />
          </FileDropZone>
        )}
      </div>
      <GlossaryCommandBar
        ready={glossary_page_state.quality_status === "ready"}
        enabled={glossary_page_state.enabled}
        preset_items={glossary_page_state.presets.preset_items}
        preset_menu_open={glossary_page_state.presets.preset_menu_open}
        selected_entry_count={glossary_page_state.table.selected_entry_ids.length}
        readonly={glossary_page_state.readonly}
        on_toggle_enabled={glossary_page_state.update_enabled}
        on_create={glossary_page_state.editing.open_create_dialog}
        on_delete_selected={glossary_page_state.editing.delete_selected_entries}
        on_import={glossary_page_state.editing.import_entries_from_picker}
        on_export={glossary_page_state.editing.export_entries_from_picker}
        on_open_preset_menu={glossary_page_state.presets.open_preset_menu}
        on_apply_preset={glossary_page_state.editing.apply_preset}
        on_request_reset={glossary_page_state.editing.request_reset_entries}
        on_request_save_preset={glossary_page_state.presets.request_save_preset}
        on_request_rename_preset={glossary_page_state.presets.request_rename_preset}
        on_request_delete_preset={glossary_page_state.presets.request_delete_preset}
        on_set_default_preset={glossary_page_state.presets.set_default_preset}
        on_cancel_default_preset={glossary_page_state.presets.cancel_default_preset}
        on_preset_menu_open_change={glossary_page_state.presets.set_preset_menu_open}
      />
      <GlossaryEditDialog
        error_message={glossary_page_state.editing.dialog_state.error_message}
        open={glossary_page_state.editing.dialog_state.open}
        entry={glossary_page_state.editing.dialog_state.draft_entry}
        saving={glossary_page_state.editing.dialog_state.saving}
        readonly={glossary_page_state.readonly}
        on_change={glossary_page_state.editing.update_dialog_draft}
        on_save={glossary_page_state.editing.save_dialog_entry}
        on_close={glossary_page_state.editing.request_close_dialog}
      />
      <QualityRuleConfirmDialog
        state={glossary_page_state.editing.confirm_state}
        on_confirm={() => {
          void glossary_page_state.editing.confirm_pending_action();
        }}
        on_close={glossary_page_state.editing.close_confirm_dialog}
      />
      <QualityRuleDuplicateConfirmDialog
        state={glossary_page_state.editing.import_confirm_state}
        on_skip={glossary_page_state.editing.import_duplicate_skip}
        on_overwrite={glossary_page_state.editing.import_duplicate_overwrite}
        on_close={glossary_page_state.editing.close_import_duplicate_confirm}
      />
      <QualityRuleConfirmDialog
        state={glossary_page_state.presets.confirm_state}
        on_confirm={glossary_page_state.presets.confirm_pending_action}
        on_close={glossary_page_state.presets.close_confirm_dialog}
      />
      <PresetNameDialog
        state={glossary_page_state.presets.preset_input_state}
        on_change={glossary_page_state.presets.update_preset_input_value}
        on_submit={() => {
          void glossary_page_state.presets.submit_preset_input();
        }}
        on_close={glossary_page_state.presets.close_preset_input_dialog}
      />
    </div>
  );
}
