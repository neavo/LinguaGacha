import { type ProofreadingContentFilters } from "@frontend/pages/proofreading-page/proofreading-filter-state";
import type {
  ProofreadingFile,
  ProofreadingFileSelection,
} from "@shared/proofreading/proofreading-types";
import type { ProjectDataSection, ProjectDataSectionRevisions } from "@shared/project-event";
import type { ItemManualStatus } from "@domain/item";
import type { ProofreadingCommandPlan } from "@shared/proofreading/proofreading-command-planner";
import type {
  ProofreadingConfirmationAction,
  ProofreadingDialogState,
  ProofreadingPendingConfirmation,
} from "@frontend/pages/proofreading-page/proofreading-page-ui-types";
import type {
  AppTableScrollAnchor,
  AppTableScrollTarget,
  AppTableSelectionChange,
  AppTableSortState,
} from "@frontend/widgets/app-table/app-table-types";
import type { ProofreadingApiClient } from "./proofreading-api-client";
import type {
  ProofreadingFilterPanelState,
  ProofreadingItem,
  ProofreadingSearchScope,
  ProofreadingClientItem,
} from "@shared/proofreading/proofreading-types";

export const PROOFREADING_REQUIRED_SECTIONS: ProjectDataSection[] = [
  "project",
  "files",
  "items",
  "quality",
  "proofreading",
];

// 打开弹窗与双向续载共用同一个分页查询。
export type ReadProofreadingContext = ProofreadingApiClient["read_proofreading_context"];

/** 返回工程提交是否成功，成功后的弹窗动作由调用者负责。 */
export type ProofreadingProjectWriteRunner = (args: {
  path: string;
  plan: ProofreadingCommandPlan | null;
  fallback_error_key:
    | "app.feedback.save_failed"
    | "proofreading_page.feedback.replace_failed"
    | "proofreading_page.feedback.clear_translation_failed"
    | "app.feedback.modify_failed";
  preferred_row_id?: string | null;
  pending_replace_cursor?: number;
  success_message_builder?: (changed_count: number) => string;
  empty_warning_message?: string;
}) => Promise<boolean>;

// session 恢复排序的白名单，避免旧列 id 进入列表查询。
const PROOFREADING_SORT_COLUMN_IDS = new Set(["src", "dst", "status"]);

/**
 * 只恢复当前表格支持的排序列，并切断 session 快照对象引用。
 */
export function normalize_proofreading_sort_state(
  sort_state: AppTableSortState | null,
): AppTableSortState | null {
  if (sort_state === null || !PROOFREADING_SORT_COLUMN_IDS.has(sort_state.column_id)) {
    return null;
  }

  return { column_id: sort_state.column_id, direction: sort_state.direction };
}

export type UseProofreadingPageStateResult = {
  retry: () => void;
  files: ProofreadingFile[];
  file_selection: ProofreadingFileSelection;
  update_file_selection: (choice: ProofreadingFileSelection) => void;
  cache_status: "idle" | "refreshing" | "ready" | "error";
  list_revisions: ProjectDataSectionRevisions;
  required_sections: ProjectDataSection[];
  settled_project_path: string;
  is_refreshing: boolean;
  is_writing: boolean;
  readonly: boolean;
  search_keyword: string;
  replace_text: string;
  search_scope: ProofreadingSearchScope;
  is_regex: boolean;
  invalid_regex_message: string | null;
  filter_dialog_filters: ProofreadingContentFilters;
  filter_panel: ProofreadingFilterPanelState;
  filter_panel_loading: boolean;
  visible_items: ProofreadingClientItem[];
  has_list_view: boolean; // 空结果也有可复用的视图。
  visible_row_count: number;
  sort_state: AppTableSortState | null;
  selected_row_ids: string[];
  active_row_id: string | null;
  anchor_row_id: string | null;
  scroll_to_row: AppTableScrollTarget | null;
  preserve_scroll_anchor: AppTableScrollAnchor;
  retranslating_row_ids: string[];
  filter_dialog_open: boolean;
  dialog_state: ProofreadingDialogState;
  dialog_item: ProofreadingItem | null;
  pending_confirmation: ProofreadingPendingConfirmation | null;
  update_search_keyword: (next_keyword: string) => void;
  update_replace_text: (next_replace_text: string) => void;
  update_search_scope: (next_scope: ProofreadingSearchScope) => void;
  update_regex: (next_is_regex: boolean) => void;
  apply_table_selection: (payload: AppTableSelectionChange) => void;
  apply_table_sort_state: (next_sort_state: AppTableSortState | null) => void;
  get_visible_row_at_index: (index: number) => ProofreadingClientItem | undefined;
  get_visible_row_id_at_index: (index: number) => string | undefined;
  resolve_visible_row_index: (row_id: string) => number | undefined;
  resolve_visible_row_index_async: (row_id: string) => Promise<number | undefined>;
  resolve_visible_row_ids_range: (range: { start: number; count: number }) => Promise<string[]>;
  read_visible_range: (range: { start: number; count: number }) => void;
  handle_table_selection_error: (error: unknown) => void;
  open_filter_dialog: () => void;
  close_filter_dialog: () => void;
  update_filter_dialog_filters: (next_filters: ProofreadingContentFilters) => void;
  confirm_filter_dialog_filters: () => Promise<void>;
  open_edit_dialog: (row_id: string) => void;
  request_close_dialog: () => void;
  update_dialog_draft: (patch: Partial<ProofreadingDialogState["draft_item"]>) => void;
  open_dialog_view: (kind: "context" | "raw-data") => Promise<void>;
  read_context_page: ReadProofreadingContext;
  open_context_item: (row_id: string) => Promise<void>;
  return_to_edit: () => void;
  save_dialog_entry: () => Promise<void>;
  replace_next_visible_match: () => Promise<void>;
  replace_all_visible_matches: () => Promise<void>;
  request_retranslate_row_ids: (row_ids: string[], preferred_row_id?: string | null) => void;
  request_clear_translation_row_ids: (row_ids: string[], preferred_row_id?: string | null) => void;
  request_set_translation_status_row_ids: (
    row_ids: string[],
    status: ItemManualStatus,
    preferred_row_id?: string | null,
  ) => void;
  confirm_pending_confirmation: (action: ProofreadingConfirmationAction) => Promise<void>;
  close_pending_confirmation: () => void;
};
