import type { ProjectStore } from "@frontend/app/state/project-store-registry";
import {
  clone_content_filters,
  type ProofreadingContentFilters,
  clone_proofreading_filter_selection,
  create_default_proofreading_filter_selection,
  type ProofreadingViewFilterState,
} from "@frontend/pages/proofreading-page/proofreading-filter-state";
import {
  startTransition,
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import type { TextResolver } from "@shared/i18n";
import {
  INPUT_QUERY_DEBOUNCE_MS,
  useDebouncedCallback,
  type DebouncedCallback,
} from "@frontend/widgets/interactions/use-debounce";
import type { ProofreadingApiClient } from "@frontend/pages/proofreading-page/proofreading-api-client";
import {
  clone_proofreading_filter_options,
  create_empty_proofreading_filter_panel_state,
  create_empty_proofreading_list_view,
  type ProofreadingClientItem,
  type ProofreadingFilterOptions,
  type ProofreadingFilterPanelState,
  type ProofreadingListView,
} from "@shared/proofreading/proofreading-types";
import type {
  ProofreadingListWindow,
  ProofreadingListViewQuery,
  ProofreadingSyncState,
} from "@shared/proofreading/proofreading-reader";
import type { ProjectDataSectionRevisions } from "@shared/project-event";

import {
  PROOFREADING_INITIAL_WINDOW_ROWS,
  PROOFREADING_WINDOW_PREFETCH_ROWS,
  build_filter_panel_signature,
  build_refreshed_proofreading_list_view,
  is_proofreading_list_window_covered,
  resolve_list_view_window_bounds,
  resolve_prefetched_list_window_bounds,
  resolve_requested_sync_mode,
  type ProofreadingListSnapshot,
  type ProofreadingListWindowBounds,
  type ProofreadingPageSnapshot,
  type ProofreadingRefreshSignal,
  type ProofreadingResolvedListQuery,
} from "@frontend/pages/proofreading-page/proofreading-list-query-utils";

type UseProofreadingCacheActionsOptions = {
  initial_snapshot: ProofreadingPageSnapshot | undefined;
  page_snapshots: ProjectStore["pageSnapshots"] | undefined;
  change_seq: number;
  cached_seq: number | undefined;
  cache_status: "idle" | "refreshing" | "ready" | "error";
  project_path: string;
  source_language: string;
  target_language: string;
  proofreading_runtime_client_ref: MutableRefObject<ProofreadingApiClient>;
  cancel_pending_cache_bound_queries: () => void;
  is_filter_dialog_open: () => boolean;
  publish_refresh_scroll_anchor: (current_view: ProofreadingListView) => string | null;
  read_filter_selection: () => ProofreadingViewFilterState["selection"];
  handle_api_error: (error: unknown, fallback_message: string) => void;
  resolve_current_list_query: () => ProofreadingResolvedListQuery;
  set_cache_status: Dispatch<SetStateAction<"idle" | "refreshing" | "ready" | "error">>;
  set_default_filters: (filters: ProofreadingFilterOptions) => void;
  set_list_revisions: Dispatch<SetStateAction<ProjectDataSectionRevisions>>; // 列表内写入锁
  set_filter_dialog_filters: (filters: ProofreadingContentFilters) => void;
  set_filter_dialog_open: (open: boolean) => void;
  set_filter_panel: Dispatch<SetStateAction<ProofreadingFilterPanelState>>;
  set_filter_panel_loading: Dispatch<SetStateAction<boolean>>;
  set_is_refreshing: Dispatch<SetStateAction<boolean>>;
  set_list_snapshot: Dispatch<SetStateAction<ProofreadingListSnapshot>>;
  set_settled_project_path: Dispatch<SetStateAction<string>>;
  set_files: Dispatch<SetStateAction<ProofreadingSyncState["files"] | undefined>>;
  update_table_filter_state: (
    patch: Partial<ProofreadingViewFilterState>,
    options?: { persist?: boolean },
  ) => void;
  t: TextResolver;
};

/** 重建、窗口范围与定位意图共用一个查询入口。 */
type ProofreadingListQueryOptions = {
  rebuild?: boolean;
  window_bounds?: ProofreadingListWindowBounds;
  window_anchor?: ProofreadingListViewQuery["window_anchor"];
  scroll_to_row_id?: string | null;
};

type UseProofreadingCacheActionsResult = {
  refresh_snapshot: (
    mode: ProofreadingRefreshSignal["mode"],
    options?: { reset_filters?: boolean },
  ) => Promise<void>;
  query_list_view: (
    query: ProofreadingResolvedListQuery,
    options?: ProofreadingListQueryOptions,
  ) => Promise<ProofreadingListSnapshot | null>;
  publish_list_snapshot: (snapshot: ProofreadingListSnapshot) => void;
  run_filter_panel_query: (
    filters: ProofreadingContentFilters,
    options?: {
      force?: boolean;
      mark_loading?: boolean;
    },
  ) => Promise<ProofreadingFilterPanelState | null>;
  filter_panel_query_scheduler: DebouncedCallback<[ProofreadingContentFilters]>;
  warm_filter_panel_query: (filters: ProofreadingFilterOptions) => void;
  read_list_window: (range: {
    start: number;
    count: number;
  }) => Promise<ProofreadingListWindow | null>;
  clear_visible_range: () => void;
  read_items_by_row_ids: (row_ids: string[]) => Promise<ProofreadingClientItem[]>;
  read_current_view_row_ids: (start: number, count: number) => Promise<string[]>;
  read_sync_state: () => ProofreadingSyncState | null;
  cancel_in_flight_queries: () => void;
  reset_cache_runtime: () => void;
};

/**
 * 管理校对缓存同步和列表读取；所有异步结果都通过查询意图与 request id 校验后发布。
 */
export function useProofreadingCacheActions(
  options: UseProofreadingCacheActionsOptions,
): UseProofreadingCacheActionsResult {
  const {
    cancel_pending_cache_bound_queries,
    handle_api_error,
    page_snapshots,
    project_path,
    set_files,
    set_list_snapshot,
    t,
  } = options;
  const refresh_generation_ref = useRef(0);
  const list_view_request_id_ref = useRef(0);
  const list_window_request_id_ref = useRef(0);
  const filter_panel_request_id_ref = useRef(0);
  // 刷新进行中禁止旁路写回快照，避免旧窗口携带新修订落盘。
  const refreshing_ref = useRef(false);
  // 避免同一 revision 和筛选参数重复请求筛选面板。
  const last_filter_panel_signature_ref = useRef(
    options.initial_snapshot?.filter_panel_signature ?? "",
  );
  const filter_panel_ref = useRef<ProofreadingFilterPanelState>(
    options.initial_snapshot?.filter_panel ?? create_empty_proofreading_filter_panel_state(),
  );
  // 避免虚拟列表重复读取同一预取窗口。
  const last_visible_range_signature_ref = useRef("");
  const sync_state_ref = useRef<ProofreadingSyncState | null>(
    options.initial_snapshot?.sync_state ?? null,
  );
  const loaded_seq = useRef(options.cached_seq ?? 0); // 只推进到已完成同步的请求起点。
  // 将 view 与创建它的查询意图绑定，避免异步刷新从平行 ref 反推身份。
  const list_snapshot_ref = useRef<ProofreadingListSnapshot>(
    options.initial_snapshot?.list_snapshot ?? {
      query_intent_key: "",
      view: create_empty_proofreading_list_view(),
      scroll_to_row: null,
    },
  );
  // 记录 AppTable 最新可见范围，delta 刷新优先复用这个窗口。
  const visible_range_ref = useRef<ProofreadingListWindowBounds | null>(null);
  // 标记项目身份切换后的首轮 sync 需要回到最新默认筛选。
  const pending_reset_filters_ref = useRef(false);

  /** 在非刷新态且视图属于当前工程时同步写回工程快照，主动滚动不跨页面重放。 */
  const save_page_snapshot = useCallback((): void => {
    const sync_state = sync_state_ref.current;
    const current = list_snapshot_ref.current;
    if (
      refreshing_ref.current ||
      sync_state?.projectId !== project_path ||
      current.view.view_id === ""
    ) {
      return;
    }
    const data: ProofreadingPageSnapshot = {
      sync_state,
      list_snapshot: { ...current, scroll_to_row: null },
      filter_panel: filter_panel_ref.current,
      filter_panel_signature: last_filter_panel_signature_ref.current,
    };
    page_snapshots?.set("proofreading", { seq: loaded_seq.current, data });
  }, [page_snapshots, project_path]);

  /** 离页、切换工程与 StrictMode 重放清理时作废全部在途请求。 */
  const cancel_in_flight_queries = useCallback((): void => {
    refresh_generation_ref.current += 1;
    list_view_request_id_ref.current += 1;
    list_window_request_id_ref.current += 1;
    filter_panel_request_id_ref.current += 1;
    refreshing_ref.current = false;
  }, []);

  // 面板统计与列表视图分离缓存，避免滚动或 delta 内容刷新重复计算筛选计数。
  const run_filter_panel_query = useCallback(
    async (
      content_filters: ProofreadingContentFilters,
      query_options?: {
        force?: boolean;
        mark_loading?: boolean;
      },
    ) => {
      const sync_state = sync_state_ref.current;
      if (sync_state === null) {
        return null;
      }

      const filters = {
        ...content_filters,
        files: options.resolve_current_list_query().query.filters.files,
      };
      const query_signature = build_filter_panel_signature({
        revisions: sync_state.revisions,
        filters,
      });
      if (!query_options?.force && query_signature === last_filter_panel_signature_ref.current) {
        return filter_panel_ref.current;
      }

      filter_panel_request_id_ref.current += 1;
      const request_id = filter_panel_request_id_ref.current;
      if (query_options?.mark_loading !== false) {
        options.set_filter_panel_loading(true);
      }

      try {
        let next_filter_panel: ProofreadingFilterPanelState;
        try {
          next_filter_panel =
            await options.proofreading_runtime_client_ref.current.build_proofreading_filter_panel({
              filters,
            });
        } catch (error) {
          if (request_id !== filter_panel_request_id_ref.current) {
            return null;
          }

          throw error;
        }
        if (request_id !== filter_panel_request_id_ref.current) {
          return null;
        }

        last_filter_panel_signature_ref.current = query_signature;
        filter_panel_ref.current = next_filter_panel;
        save_page_snapshot();
        startTransition(() => {
          options.set_filter_panel(next_filter_panel);
        });
        return next_filter_panel;
      } finally {
        if (request_id === filter_panel_request_id_ref.current) {
          options.set_filter_panel_loading(false);
        }
      }
    },
    [options, save_page_snapshot],
  );

  const filter_panel_query_scheduler = useDebouncedCallback(
    (filters: ProofreadingContentFilters): void => {
      void run_filter_panel_query(filters, {
        mark_loading: true,
      }).catch((error) => {
        handle_api_error(error, t("app.feedback.refresh_failed"));
      });
    },
    INPUT_QUERY_DEBOUNCE_MS,
  );

  /** 列表发布后后台补读统计，统一反馈读取失败。 */
  const warm_filter_panel_query = useCallback(
    (filters: ProofreadingFilterOptions): void => {
      void run_filter_panel_query(filters, {
        force: true,
        mark_loading: false,
      }).catch((error) => {
        handle_api_error(error, t("app.feedback.refresh_failed"));
      });
    },
    [handle_api_error, run_filter_panel_query, t],
  );

  const invalidate_list_view_requests = useCallback((): void => {
    list_view_request_id_ref.current += 1;
    list_window_request_id_ref.current += 1;
    last_visible_range_signature_ref.current = "";
  }, []);

  const invalidate_cache_bound_queries = useCallback((): void => {
    // cache 身份切换时，所有依赖 sync_state_ref 的待发布/在途查询都必须失效。
    cancel_pending_cache_bound_queries();
    filter_panel_query_scheduler.cancel();
    invalidate_list_view_requests();
    filter_panel_request_id_ref.current += 1;
    last_filter_panel_signature_ref.current = "";
  }, [
    cancel_pending_cache_bound_queries,
    filter_panel_query_scheduler,
    invalidate_list_view_requests,
  ]);

  const read_sync_state = useCallback((): ProofreadingSyncState | null => {
    return sync_state_ref.current;
  }, []);

  const clear_visible_range = useCallback((): void => {
    visible_range_ref.current = null;
  }, []);

  // 仅重置缓存运行态与在途查询；表格选区、弹窗与反馈等页面 UI 状态由调用方清理。
  const reset_cache_runtime = useCallback((): void => {
    cancel_in_flight_queries();
    invalidate_cache_bound_queries();
    sync_state_ref.current = null;
    loaded_seq.current = 0;
    filter_panel_ref.current = create_empty_proofreading_filter_panel_state();
    set_files(undefined);
    visible_range_ref.current = null;
    pending_reset_filters_ref.current = false;
    const empty_list_snapshot: ProofreadingListSnapshot = {
      query_intent_key: "",
      view: create_empty_proofreading_list_view(),
      scroll_to_row: null,
    };
    list_snapshot_ref.current = empty_list_snapshot;
    set_list_snapshot(empty_list_snapshot);
  }, [cancel_in_flight_queries, invalidate_cache_bound_queries, set_files, set_list_snapshot]);

  // 唯一列表构建出口：读取明确的查询意图快照，以 request id 阻止过期结果发布。
  const query_list_view = useCallback(
    async (
      resolved_query: ProofreadingResolvedListQuery,
      query_options?: ProofreadingListQueryOptions,
    ) => {
      const sync_state = sync_state_ref.current;
      if (sync_state === null) {
        return null;
      }

      const current_snapshot = list_snapshot_ref.current;
      // 相同意图直接复用稳定视图；显式 rebuild 用于用户确认筛选和刷新兜底。
      if (
        !query_options?.rebuild &&
        query_options?.scroll_to_row_id === undefined &&
        current_snapshot.view.view_id !== "" &&
        resolved_query.query_intent_key === current_snapshot.query_intent_key
      ) {
        return current_snapshot;
      }

      list_view_request_id_ref.current += 1;
      const request_id = list_view_request_id_ref.current;
      let next_list_view: ProofreadingListView;
      try {
        const scroll_to_row_id = query_options?.scroll_to_row_id ?? null;
        const list_view_query = {
          ...resolved_query.query,
          window_start: query_options?.window_bounds?.start ?? 0,
          window_count:
            query_options?.window_bounds?.count ??
            (scroll_to_row_id === null
              ? PROOFREADING_INITIAL_WINDOW_ROWS
              : PROOFREADING_INITIAL_WINDOW_ROWS + PROOFREADING_WINDOW_PREFETCH_ROWS * 2),
          ...(query_options?.window_anchor === undefined
            ? {}
            : { window_anchor: query_options.window_anchor }),
          ...(scroll_to_row_id === null
            ? {}
            : {
                window_anchor: {
                  row_id: scroll_to_row_id,
                  offset: PROOFREADING_WINDOW_PREFETCH_ROWS,
                },
              }),
        };
        next_list_view =
          await options.proofreading_runtime_client_ref.current.build_proofreading_list_view(
            list_view_query,
          );
      } catch (error) {
        if (request_id !== list_view_request_id_ref.current) {
          return null;
        }

        throw error;
      }
      if (request_id !== list_view_request_id_ref.current) {
        return null;
      }

      const next_snapshot: ProofreadingListSnapshot = {
        query_intent_key: resolved_query.query_intent_key,
        view: next_list_view,
        scroll_to_row:
          query_options?.scroll_to_row_id !== undefined &&
          query_options.scroll_to_row_id !== null &&
          next_list_view.window_rows.some((row) => {
            return row.row_id === query_options.scroll_to_row_id;
          })
            ? { row_id: query_options.scroll_to_row_id, revision: request_id }
            : null,
      };
      return next_snapshot;
    },
    [options],
  );

  // 发布函数同步 ref、工程快照与 state，调用方决定是否和选区一起放进 transition。
  const publish_list_snapshot = useCallback(
    (snapshot: ProofreadingListSnapshot): void => {
      list_snapshot_ref.current = snapshot;
      save_page_snapshot();
      set_list_snapshot(snapshot);
    },
    [save_page_snapshot, set_list_snapshot],
  );

  // 虚拟列表窗口读取只接受当前 view_id 的响应，并与查询意图快照原子发布。
  const read_list_window = useCallback(
    async (range: { start: number; count: number }): Promise<ProofreadingListWindow | null> => {
      visible_range_ref.current = {
        start: range.start,
        count: range.count,
      };
      const current_view = list_snapshot_ref.current.view;
      if (current_view.view_id === "" || current_view.row_count <= 0 || range.count <= 0) {
        return null;
      }

      const window_bounds = resolve_prefetched_list_window_bounds({
        range,
        row_count: current_view.row_count,
      });
      if (
        is_proofreading_list_window_covered({
          list_view: current_view,
          window_bounds,
        })
      ) {
        return null;
      }
      const range_signature = `${current_view.view_id}:${window_bounds.start}:${window_bounds.count}`;
      if (range_signature === last_visible_range_signature_ref.current) {
        return null;
      }

      last_visible_range_signature_ref.current = range_signature;
      list_window_request_id_ref.current += 1;
      const request_id = list_window_request_id_ref.current;
      let next_window: ProofreadingListWindow;
      try {
        next_window =
          await options.proofreading_runtime_client_ref.current.read_proofreading_list_window({
            view_id: current_view.view_id,
            start: window_bounds.start,
            count: window_bounds.count,
          });
      } catch (error) {
        if (request_id !== list_window_request_id_ref.current) {
          return null;
        }

        last_visible_range_signature_ref.current = "";
        throw error;
      }
      if (request_id !== list_window_request_id_ref.current) {
        return null;
      }

      const latest_snapshot = list_snapshot_ref.current;
      if (next_window.view_id !== latest_snapshot.view.view_id) {
        return null;
      }

      const next_snapshot: ProofreadingListSnapshot = {
        query_intent_key: latest_snapshot.query_intent_key,
        scroll_to_row: latest_snapshot.scroll_to_row,
        view: {
          ...latest_snapshot.view,
          row_count: next_window.row_count,
          window_start: next_window.start,
          window_rows: next_window.rows,
        },
      };
      list_snapshot_ref.current = next_snapshot;
      save_page_snapshot();
      startTransition(() => {
        options.set_list_snapshot((previous_snapshot) => {
          if (
            previous_snapshot.view.view_id !== next_window.view_id ||
            previous_snapshot.query_intent_key !== latest_snapshot.query_intent_key
          ) {
            return previous_snapshot;
          }

          return next_snapshot;
        });
      });
      return next_window;
    },
    [options, save_page_snapshot],
  );

  // 批量操作优先复用当前窗口，缺失行再通过后端稳定视图补读。
  const read_items_by_row_ids = useCallback(
    async (row_ids: string[]): Promise<ProofreadingClientItem[]> => {
      if (row_ids.length === 0) {
        return [];
      }

      const items_by_row_id = new Map(
        list_snapshot_ref.current.view.window_rows.map((item) => [item.row_id, item] as const),
      );
      const missing_row_ids = row_ids.filter((row_id) => {
        return !items_by_row_id.has(row_id);
      });
      if (missing_row_ids.length > 0) {
        const fetched_items =
          await options.proofreading_runtime_client_ref.current.read_proofreading_items_by_row_ids({
            row_ids: missing_row_ids,
          });
        fetched_items.forEach((item) => {
          items_by_row_id.set(item.row_id, item);
        });
      }

      return row_ids.flatMap((row_id) => {
        const item = items_by_row_id.get(row_id);
        return item === undefined ? [] : [item];
      });
    },
    [options],
  );

  // 窗口外选区只通过当前 view_id 解析，避免前端重建整份 row_id 集合。
  const read_current_view_row_ids = useCallback(
    async (start: number, count: number): Promise<string[]> => {
      const current_view = list_snapshot_ref.current.view;
      if (current_view.view_id === "" || count <= 0) {
        return [];
      }

      return await options.proofreading_runtime_client_ref.current.read_proofreading_row_ids_range({
        view_id: current_view.view_id,
        start,
        count,
      });
    },
    [options],
  );

  // 刷新状态机统一决定 noop、delta 复用或完整 list query，调用方不分叉缓存语义。
  async function refresh_snapshot(
    mode: ProofreadingRefreshSignal["mode"],
    refresh_options?: { reset_filters?: boolean },
  ): Promise<void> {
    if (refresh_options?.reset_filters) {
      pending_reset_filters_ref.current = true;
    }
    const previous_sync_state = sync_state_ref.current;
    const sync_mode = resolve_requested_sync_mode({
      cache_status: options.cache_status,
      sync_state: previous_sync_state,
      project_path: options.project_path,
      sourceLanguage: options.source_language,
      targetLanguage: options.target_language,
      signal_mode: mode,
    });
    if (sync_mode === "noop") return; // 仅有状态通知时，进行中的列表读取仍拥有发布权。

    const request_id = ++refresh_generation_ref.current;
    // 在同步请求发出前锁定变更序号，防止在途新增事件被误记为已消费。
    const captured_seq = options.change_seq;
    try {
      const previous_list_snapshot = list_snapshot_ref.current;
      const previous_query_intent_key = options.resolve_current_list_query().query_intent_key;
      // 默认筛选的具体值可随 sync 漂移；只有用户查询意图不变时才允许复用旧成员集合。
      const can_reuse_current_view_base =
        sync_mode === "delta" &&
        options.cache_status === "ready" &&
        previous_sync_state !== null &&
        previous_sync_state.projectId === options.project_path &&
        previous_sync_state.sourceLanguage === options.source_language &&
        previous_sync_state.targetLanguage === options.target_language &&
        previous_list_snapshot.view.view_id !== "" &&
        previous_list_snapshot.query_intent_key === previous_query_intent_key;

      invalidate_cache_bound_queries();
      if (sync_mode === "full") {
        options.set_filter_panel_loading(false);
        options.set_filter_dialog_open(false);
      }
      refreshing_ref.current = true;
      options.set_is_refreshing(true);
      options.set_cache_status("refreshing");

      if (sync_mode === "full") {
        sync_state_ref.current = null;
      }
      const sync_state = (
        await options.proofreading_runtime_client_ref.current.sync_proofreading_cache({
          sourceLanguage: options.source_language,
          targetLanguage: options.target_language,
        })
      ).syncState;

      if (request_id !== refresh_generation_ref.current) {
        return;
      }

      const nextDefaultFilters = clone_proofreading_filter_options(sync_state.defaultFilters);
      const next_filter_selection = pending_reset_filters_ref.current
        ? create_default_proofreading_filter_selection(nextDefaultFilters)
        : clone_proofreading_filter_selection(options.read_filter_selection());

      sync_state_ref.current = sync_state;
      set_files(sync_state.files);
      options.set_default_filters(nextDefaultFilters);
      options.update_table_filter_state(
        {
          selection: next_filter_selection,
        },
        {
          persist: false,
        },
      );
      const next_resolved_query = options.resolve_current_list_query();
      const next_filters = next_resolved_query.query.filters;
      const can_reuse_current_view =
        can_reuse_current_view_base &&
        next_resolved_query.query_intent_key === previous_list_snapshot.query_intent_key;
      const visible_range_bounds = visible_range_ref.current;
      const refresh_window_bounds = can_reuse_current_view
        ? visible_range_bounds === null
          ? resolve_list_view_window_bounds(previous_list_snapshot.view)
          : resolve_prefetched_list_window_bounds({
              range: visible_range_bounds,
              row_count: previous_list_snapshot.view.row_count,
            })
        : undefined;
      const refresh_anchor_id = can_reuse_current_view
        ? options.publish_refresh_scroll_anchor(previous_list_snapshot.view)
        : null;
      if (sync_mode !== "delta" || !options.is_filter_dialog_open()) {
        const next_dialog_filters = clone_content_filters(next_filters);
        options.set_filter_dialog_filters(next_dialog_filters);
      }

      let next_list_view: ProofreadingListView | null = null;
      let should_build_list_view = true;
      if (can_reuse_current_view && refresh_window_bounds !== undefined) {
        // sync 等待期间可能启动新查询；本轮刷新发布前必须让它们失效。
        invalidate_list_view_requests();
        const next_window =
          await options.proofreading_runtime_client_ref.current.read_proofreading_list_window({
            view_id: previous_list_snapshot.view.view_id,
            start: refresh_window_bounds.start,
            count: refresh_window_bounds.count,
          });
        if (request_id !== refresh_generation_ref.current) {
          return;
        }

        if (
          next_window.view_id === previous_list_snapshot.view.view_id &&
          list_snapshot_ref.current.view.view_id === previous_list_snapshot.view.view_id &&
          list_snapshot_ref.current.query_intent_key === previous_list_snapshot.query_intent_key &&
          options.resolve_current_list_query().query_intent_key ===
            previous_list_snapshot.query_intent_key
        ) {
          next_list_view = build_refreshed_proofreading_list_view({
            previous_view: previous_list_snapshot.view,
            sync_state,
            window: next_window,
          });
          const next_list_snapshot: ProofreadingListSnapshot = {
            query_intent_key: previous_list_snapshot.query_intent_key,
            view: next_list_view,
            scroll_to_row: previous_list_snapshot.scroll_to_row,
          };
          list_snapshot_ref.current = next_list_snapshot;
          last_visible_range_signature_ref.current = `${next_window.view_id}:${refresh_window_bounds.start}:${refresh_window_bounds.count}`;
          startTransition(() => {
            set_list_snapshot((current_snapshot) => {
              return current_snapshot.view.view_id === previous_list_snapshot.view.view_id &&
                current_snapshot.query_intent_key === previous_list_snapshot.query_intent_key
                ? next_list_snapshot
                : current_snapshot;
            });
          });
          should_build_list_view = false;
        }
      }
      if (should_build_list_view) {
        // 意图变化或旧窗口失效时统一走 list query，避免在刷新路径复制成员重算规则。
        const snapshot = await query_list_view(options.resolve_current_list_query(), {
          rebuild: true,
          ...(can_reuse_current_view && refresh_window_bounds !== undefined
            ? { window_bounds: refresh_window_bounds }
            : {}),
          ...(refresh_anchor_id === null
            ? {}
            : {
                window_anchor: {
                  row_id: refresh_anchor_id,
                  offset: previous_list_snapshot.view.window_rows.findIndex(
                    (row) => row.row_id === refresh_anchor_id,
                  ),
                },
              }),
        });
        if (snapshot !== null && request_id === refresh_generation_ref.current) {
          if (previous_list_snapshot.view.view_id === "") publish_list_snapshot(snapshot);
          else startTransition(() => publish_list_snapshot(snapshot));
          next_list_view = snapshot.view;
        }
      }
      if (request_id !== refresh_generation_ref.current) {
        return;
      }

      refreshing_ref.current = false;
      loaded_seq.current = captured_seq;
      save_page_snapshot();
      if (next_list_view !== null) {
        warm_filter_panel_query(options.resolve_current_list_query().query.filters);
      }
      options.set_cache_status("ready");
      // syncState.revisions 同时维持列表缓存身份与列表派生写入锁。
      options.set_list_revisions(sync_state.revisions);
      options.set_settled_project_path(options.project_path);
    } catch (error) {
      if (request_id !== refresh_generation_ref.current) {
        return;
      }

      options.handle_api_error(error, t("app.feedback.refresh_failed"));
      options.set_cache_status("error");
      options.set_settled_project_path(options.project_path);
    } finally {
      if (request_id === refresh_generation_ref.current) {
        refreshing_ref.current = false;
        pending_reset_filters_ref.current = false;
        options.set_is_refreshing(false);
      }
    }
  }

  return {
    refresh_snapshot,
    query_list_view,
    publish_list_snapshot,
    run_filter_panel_query,
    filter_panel_query_scheduler,
    warm_filter_panel_query,
    read_list_window,
    clear_visible_range,
    read_items_by_row_ids,
    read_current_view_row_ids,
    read_sync_state,
    cancel_in_flight_queries,
    reset_cache_runtime,
  };
}
