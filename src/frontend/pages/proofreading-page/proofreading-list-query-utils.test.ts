import { describe, expect, it } from "vitest";
import {
  clone_proofreading_view_filter_state,
  create_empty_filter_options,
  create_empty_proofreading_view_filter_state,
  create_proofreading_view_filter_state,
  create_selected_proofreading_filter_selection,
} from "@frontend/pages/proofreading-page/proofreading-filter-state";
import {
  PROOFREADING_INITIAL_WINDOW_ROWS,
  build_filter_panel_signature,
  build_proofreading_list_query_intent_key,
  build_refreshed_proofreading_list_view,
  is_proofreading_list_window_covered,
  resolve_list_view_window_bounds,
  resolve_prefetched_list_window_bounds,
  resolve_proofreading_refresh_signal,
  resolve_requested_sync_mode,
} from "@frontend/pages/proofreading-page/proofreading-list-query-utils";
import {
  create_empty_proofreading_list_view,
  type ProofreadingClientItem,
} from "@shared/proofreading/proofreading-types";

describe("proofreading-list-query-utils", () => {
  it("预取窗口限制在总行数内、覆盖判定准确，delta 刷新保留 view_id 并推进 revision", () => {
    const mid = resolve_prefetched_list_window_bounds({
      range: { start: 500, count: 10 },
      row_count: 1000,
    });
    expect(mid.start).toBeLessThan(500);
    expect(mid.start + mid.count).toBeGreaterThan(510);
    const end = resolve_prefetched_list_window_bounds({
      range: { start: 990, count: 10 },
      row_count: 1000,
    });
    expect(end.start + end.count).toBe(1000);

    const view = {
      ...create_empty_proofreading_list_view(),
      projectId: "E:/demo/sample.lg",
      revisions: { files: 1, items: 7, quality: 2, proofreading: 3 },
      view_id: "view-1",
      row_count: 5,
      window_start: 1,
      window_rows: Array<ProofreadingClientItem>(3),
    };
    expect(
      is_proofreading_list_window_covered({
        list_view: view,
        window_bounds: { start: 1, count: 3 },
      }),
    ).toBe(true);
    expect(
      is_proofreading_list_window_covered({
        list_view: view,
        window_bounds: { start: 0, count: 3 },
      }),
    ).toBe(false);
    expect(
      is_proofreading_list_window_covered({
        list_view: view,
        window_bounds: { start: 2, count: 3 },
      }),
    ).toBe(false);

    const refreshed = build_refreshed_proofreading_list_view({
      previous_view: view,
      sync_state: {
        projectId: "E:/demo/sample.lg",
        sourceLanguage: "JA",
        targetLanguage: "ZH",
        revisions: { files: 1, items: 8, quality: 2, proofreading: 4 },
        files: [],
        defaultFilters: create_empty_filter_options(),
      },
      window: { view_id: "view-1", start: 0, row_count: 2, rows: [] },
    });
    expect(refreshed).toMatchObject({
      view_id: "view-1",
      row_count: 2,
      revisions: { items: 8, proofreading: 4 },
    });
    expect(resolve_list_view_window_bounds(refreshed)).toEqual({
      start: 0,
      count: PROOFREADING_INITIAL_WINDOW_ROWS,
    });
  });

  it("查询意图键与筛选面板签名忽略引用/集合顺序，但区分搜索、排序、显式筛选和 revision", () => {
    const base = create_empty_proofreading_view_filter_state();
    const key = build_proofreading_list_query_intent_key({ filter_state: base, sort_state: null });

    expect(
      build_proofreading_list_query_intent_key({
        filter_state: clone_proofreading_view_filter_state(base),
        sort_state: null,
      }),
    ).toBe(key);
    expect(
      build_proofreading_list_query_intent_key({
        filter_state: create_proofreading_view_filter_state({ ...base, search_keyword: "foo" }),
        sort_state: null,
      }),
    ).not.toBe(key);
    expect(
      build_proofreading_list_query_intent_key({
        filter_state: base,
        sort_state: { column_id: "src", direction: "ascending" },
      }),
    ).not.toBe(key);
    expect(
      build_proofreading_list_query_intent_key({
        filter_state: create_proofreading_view_filter_state({
          ...base,
          selection: create_selected_proofreading_filter_selection(create_empty_filter_options()),
        }),
        sort_state: null,
      }),
    ).not.toBe(key);

    const filters = {
      outcomes: ["NO_WARNING", "NONE", "PROCESSED"],
      files: {
        mode: "selected" as const,
        values: [{ file_path: "a.txt", internal_file_path: null }],
      },
      glossary_entry_ids: ["magic"],
      include_without_glossary_miss: true,
    };
    const revisions = { items: 7, quality: 2, proofreading: 3 };
    const sig = build_filter_panel_signature({ revisions, filters });
    expect(
      build_filter_panel_signature({
        revisions,
        filters: { ...filters, outcomes: [...filters.outcomes].reverse() },
      }),
    ).toBe(sig);
    expect(
      build_filter_panel_signature({ revisions: { ...revisions, items: 8 }, filters }),
    ).not.toBe(sig);
  });

  it("缓存身份或错误态强制 full 同步，变更信号按 section 与 delta 范围分派模式", () => {
    const sync_state = {
      projectId: "E:/demo/sample.lg",
      sourceLanguage: "JA",
      targetLanguage: "ZH",
      revisions: { files: 1, items: 7, quality: 2, proofreading: 3 },
      files: [],
      defaultFilters: create_empty_filter_options(),
    };
    const base = {
      cache_status: "ready" as const,
      sync_state,
      project_path: sync_state.projectId,
      sourceLanguage: "JA",
      targetLanguage: "ZH",
      signal_mode: "delta" as const,
    };
    expect(resolve_requested_sync_mode(base)).toBe("delta");
    expect(resolve_requested_sync_mode({ ...base, project_path: "E:/demo/other.lg" })).toBe("full");
    expect(resolve_requested_sync_mode({ ...base, targetLanguage: "EN" })).toBe("full");
    expect(resolve_requested_sync_mode({ ...base, cache_status: "error" })).toBe("full");

    expect(
      resolve_proofreading_refresh_signal({
        seq: 1,
        updated_sections: ["items"],
        results: [{ items: { mode: "delta", changedIds: [2] } }],
      }),
    ).toEqual({ seq: 1, mode: "delta" });
    expect(
      resolve_proofreading_refresh_signal({ seq: 2, updated_sections: ["items"], results: [] }),
    ).toEqual({
      seq: 2,
      mode: "full",
    });
    expect(
      resolve_proofreading_refresh_signal({ seq: 3, updated_sections: ["files"], results: [] }),
    ).toEqual({
      seq: 3,
      mode: "delta",
    });
    expect(
      resolve_proofreading_refresh_signal({
        seq: 4,
        updated_sections: ["proofreading"],
        results: [],
      }),
    ).toEqual({
      seq: 4,
      mode: "noop",
    });
    expect(
      resolve_proofreading_refresh_signal({ seq: 5, updated_sections: ["quality"], results: [] })
        ?.mode,
    ).toBe("full");
    expect(
      resolve_proofreading_refresh_signal({ seq: 6, updated_sections: ["prompts"], results: [] }),
    ).toBeNull();
  });
});
