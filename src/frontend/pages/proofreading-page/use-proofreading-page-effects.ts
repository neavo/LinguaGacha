import {
  type ProofreadingViewFilterState,
  create_default_proofreading_filter_selection,
} from "@frontend/pages/proofreading-page/proofreading-filter-state";
import { useEffect, useRef, type SetStateAction } from "react";

import type { ProofreadingLookupIntent } from "@frontend/app/navigation/types";

import type { ProofreadingRefreshSignal } from "@frontend/pages/proofreading-page/proofreading-list-query-utils";

type UseProofreadingPageEffectsOptions = {
  settled_project_path: string;
  navigation_pending: boolean; // 上下文导航拥有候选窗口，保存触发的刷新待导航结束后消费
  has_initial_ui_state: boolean;
  project_loaded: boolean;
  project_path: string;
  proofreading_change_signal: ProofreadingRefreshSignal | null;
  proofreading_lookup_intent: ProofreadingLookupIntent | null;
  clear_cache_state: () => void;
  clear_proofreading_lookup_intent: () => void;
  clear_transient_state_for_new_project: () => void;
  refresh_snapshot: (
    mode: ProofreadingRefreshSignal["mode"],
    options?: { reset_filters?: boolean },
  ) => Promise<void>;
  run_list_query_change: (change: {
    target_row_id: string | null;
    rebuild?: boolean;
  }) => Promise<void>;
  set_cache_status: (value: SetStateAction<"idle" | "refreshing" | "ready" | "error">) => void;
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
    settled_project_path,
    navigation_pending,
    has_initial_ui_state,
    project_loaded,
    project_path,
    proofreading_change_signal,
    proofreading_lookup_intent,
    clear_cache_state,
    clear_proofreading_lookup_intent,
    clear_transient_state_for_new_project,
    refresh_snapshot,
    run_list_query_change,
    set_cache_status,
    update_table_filter_state,
  } = options;

  const deferred_delta = useRef(false);
  const previous_project_loaded_ref = useRef(false);
  const previous_project_path_ref = useRef("");
  // 标记本轮进入页面是否来自 session 恢复，决定是否套用默认筛选。
  const restored_ui_state_ref = useRef(has_initial_ui_state);
  const previous_proofreading_change_seq_ref = useRef(0);

  // 项目身份切换负责清空旧缓存；session 恢复时保留用户查询意图。
  useEffect(() => {
    const previous_project_loaded = previous_project_loaded_ref.current;
    const previous_project_path = previous_project_path_ref.current;

    previous_project_loaded_ref.current = project_loaded;
    previous_project_path_ref.current = project_path;

    if (!project_loaded) {
      if (previous_project_loaded || previous_project_path !== "") {
        clear_transient_state_for_new_project();
        clear_cache_state();
        set_cache_status("idle");
      }
      return;
    }

    if (!previous_project_loaded || previous_project_path !== project_path) {
      deferred_delta.current = false;
      const restored_ui_state = restored_ui_state_ref.current;
      if (!restored_ui_state) {
        clear_transient_state_for_new_project();
      }
      restored_ui_state_ref.current = false;
      clear_cache_state();
      set_cache_status("refreshing");
      previous_proofreading_change_seq_ref.current =
        proofreading_change_signal?.seq ?? previous_proofreading_change_seq_ref.current;
      void refresh_snapshot("full", { reset_filters: !restored_ui_state });
    }
  }, [
    clear_cache_state,
    clear_transient_state_for_new_project,
    project_loaded,
    project_path,
    proofreading_change_signal,
    refresh_snapshot,
    set_cache_status,
  ]);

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
