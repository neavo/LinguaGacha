import {
  type ProofreadingViewFilterState,
  create_default_proofreading_filter_selection,
} from "@frontend/pages/proofreading-page/proofreading-filter-state";
import { useEffect, useEffectEvent, useRef } from "react";

import type { ProofreadingLookupIntent } from "@frontend/app/navigation/types";

import type { ProofreadingRefreshSignal } from "@frontend/pages/proofreading-page/proofreading-list-query-utils";

type UseProofreadingPageEffectsOptions = {
  cached_seq: number | undefined;
  section_seq: number;
  query_changed: boolean;
  settled_project_path: string;
  navigation_pending: boolean; // 上下文导航拥有候选窗口，保存触发的刷新待导航结束后消费
  has_initial_ui_state: boolean;
  project_loaded: boolean;
  project_path: string;
  proofreading_change_signal: ProofreadingRefreshSignal | null;
  proofreading_lookup_intent: ProofreadingLookupIntent | null;
  clear_proofreading_lookup_intent: () => void;
  cancel_in_flight_queries: () => void;
  reset_project_state: () => void;
  refresh_snapshot: (
    mode: ProofreadingRefreshSignal["mode"],
    options?: { reset_filters?: boolean },
  ) => Promise<void>;
  run_list_query_change: (change: {
    target_row_id: string | null;
    rebuild?: boolean;
  }) => Promise<void>;
  update_table_filter_state: (
    patch: Partial<ProofreadingViewFilterState>,
    options?: { persist?: boolean },
  ) => void;
};

/**
 * 绑定校对页的项目生命周期、外部变更、导航意图和一次性 UI 恢复副作用。
 */
export function useProofreadingPageEffects(options: UseProofreadingPageEffectsOptions): void {
  const {
    cached_seq,
    section_seq,
    query_changed,
    settled_project_path,
    navigation_pending,
    has_initial_ui_state,
    project_loaded,
    project_path,
    proofreading_change_signal,
    proofreading_lookup_intent,
    clear_proofreading_lookup_intent,
    cancel_in_flight_queries,
    reset_project_state,
    refresh_snapshot,
    run_list_query_change,
    update_table_filter_state,
  } = options;

  const deferred_delta = useRef(false);
  const mounted_path_ref = useRef<string | null>(null); // 区分首次挂载（含 StrictMode 重放）与同实例切工程。
  const previous_proofreading_change_seq_ref = useRef(0);

  const sync_project_lifecycle = useEffectEvent((next_path: string): void => {
    const previous_path = mounted_path_ref.current;
    const switched_project = previous_path !== null && previous_path !== next_path;
    mounted_path_ref.current = next_path;
    deferred_delta.current = false;
    previous_proofreading_change_seq_ref.current = proofreading_change_signal?.seq ?? 0;

    if (switched_project) reset_project_state();
    if (!project_loaded) return;

    if (switched_project || cached_seq === undefined) {
      void refresh_snapshot("full", {
        reset_filters: switched_project || !has_initial_ui_state,
      });
      return;
    }

    if (section_seq > cached_seq) {
      // 只保留了最后一条事件。跳号时无法排除中间有完整失效，必须重建列表。
      const delta = section_seq === cached_seq + 1 && proofreading_change_signal?.mode === "delta";
      void refresh_snapshot(delta ? "delta" : "full");
    } else if (query_changed && !proofreading_lookup_intent) {
      // 搜索防抖期间离页时，已保存的输入可能领先于缓存窗口。
      void run_list_query_change({ target_row_id: null });
    }
  });

  // 挂载与工程切换由同一生命周期驱动，清理与启动保持 StrictMode 对称。
  useEffect(() => {
    sync_project_lifecycle(project_loaded ? project_path : "");
    return cancel_in_flight_queries;
  }, [cancel_in_flight_queries, project_loaded, project_path]);

  // 同一项目内只按单调 change seq 消费刷新信号。
  useEffect(() => {
    if (!project_loaded || navigation_pending) return;

    let mode: ProofreadingRefreshSignal["mode"] | null = null;
    if (
      proofreading_change_signal &&
      previous_proofreading_change_seq_ref.current !== proofreading_change_signal.seq
    ) {
      previous_proofreading_change_seq_ref.current = proofreading_change_signal.seq;
      mode = proofreading_change_signal.mode;
    }
    // 首屏的默认筛选与列表分两次读取。期间的增量合并一次，完整失效则立即重建。
    if (mode === "delta") deferred_delta.current = true;
    if (mode !== "full") {
      if (settled_project_path !== project_path) return;
      if (deferred_delta.current) mode = "delta";
    }
    if (mode === null) return;
    deferred_delta.current = false;
    void refresh_snapshot(mode);
  }, [
    navigation_pending,
    project_path,
    settled_project_path,
    project_loaded,
    proofreading_change_signal,
    refresh_snapshot,
  ]);

  // 导航查找意图先写入共享表格状态，再由统一 list query 读取最新 ref。
  useEffect(() => {
    if (proofreading_lookup_intent === null) {
      return;
    }

    update_table_filter_state({
      selection: create_default_proofreading_filter_selection(),
      search_keyword: proofreading_lookup_intent.keyword,
      search_scope: proofreading_lookup_intent.scope,
      is_regex: proofreading_lookup_intent.is_regex,
    });
    void run_list_query_change({ target_row_id: null });
    clear_proofreading_lookup_intent();
  }, [
    clear_proofreading_lookup_intent,
    proofreading_lookup_intent,
    run_list_query_change,
    update_table_filter_state,
  ]);
}
