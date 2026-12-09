import { act, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AppTableSortState } from "@frontend/widgets/app-table/app-table-types";
import {
  canSortQualityRuleStatistics,
  createEmptyQualityRuleStatisticsCacheSnapshot,
  type QualityRuleStatisticsCacheSnapshot,
} from "@frontend/app/session/quality-rule-statistics-store";
import { build_quality_rule_filter_result } from "./quality-rule-filtering";
import { useQualityRuleTable } from "./use-quality-rule-table";

const page_ui = new Map<string, unknown>();
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({
    active_project: { pageUi: page_ui },
    project_snapshot: { loaded: true, path: "project.lg" },
  }),
}));

const ENTRIES = [{ entry_id: "apple" }, { entry_id: "pear" }];
const EMPTY_ENTRIES: typeof ENTRIES = [];
const empty_statistics = createEmptyQualityRuleStatisticsCacheSnapshot();
const sort_columns = new Set(["src", "hit"]);
const create_filter = () => ({ keyword: "apple", scope: "all" as const, is_regex: false });

let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  page_ui.clear();
  vi.useRealTimers();
});

it("未就绪期间不冻结空结果、取消过期防抖，显式排序立即应用当前筛选", () => {
  vi.useFakeTimers();
  let table!: ReturnType<typeof useQualityRuleTable<(typeof ENTRIES)[number], "all">>;
  function Probe({ loaded }: { loaded: boolean }) {
    const current_entries = loaded ? ENTRIES : EMPTY_ENTRIES;
    const build = useCallback(
      (filter: ReturnType<typeof create_filter>) => ({
        visible_entries: current_entries.flatMap((entry, source_index) =>
          entry.entry_id.includes(filter.keyword)
            ? [{ entry, entry_id: entry.entry_id, source_index }]
            : [],
        ),
        invalid_regex_message: null,
      }),
      [current_entries],
    );
    table = useQualityRuleTable({
      key: "quality:glossary",
      project_path: "project.lg",
      section_revision: loaded ? 1 : 0,
      loaded,
      readonly: !loaded,
      entries: current_entries,
      create_filter,
      sort_columns,
      build_result: build,
      statistics: empty_statistics,
    });
    return null;
  }

  root = createRoot(document.createElement("div"));
  const render = (loaded: boolean) => act(() => root!.render(<Probe loaded={loaded} />));

  // 读取期间修改筛选和空选区，不会覆盖已保存选区或冻结临时空列表。
  render(false);
  act(() =>
    table.session.set_selection_state({
      selected_row_ids: ["pear"],
      active_row_id: "pear",
      anchor_row_id: "pear",
    }),
  );
  act(() =>
    table.apply_table_selection({ selected_row_ids: [], active_row_id: null, anchor_row_id: null }),
  );
  expect(table.selected_entry_ids).toEqual(["pear"]);
  act(() => table.update_filter_keyword("pear"));
  act(() => void vi.runAllTimers());

  render(true);
  expect(table.filtered_entries.map((r) => r.entry_id)).toEqual(["pear"]);
  expect(table.selected_entry_ids).toEqual(["pear"]);

  // 输入筛选未防抖前触发排序，立即应用最新条件并取消待执行防抖。
  act(() => table.update_filter_keyword("apple"));
  expect(table.filtered_entries.map((r) => r.entry_id)).toEqual(["pear"]);
  act(() => table.apply_table_sort_state({ column_id: "src", direction: "descending" }));
  expect(table.filtered_entries.map((r) => r.entry_id)).toEqual(["apple"]);
  act(() => void vi.runAllTimers());
  expect(table.sort_state?.direction).toBe("descending");
  expect(table.filtered_entries.map((r) => r.entry_id)).toEqual(["apple"]);
});

it("统计到达与失效自动重排，同时保留排序意图和已有筛选成员", () => {
  const rows = [
    { entry_id: "a", src: "keep first" },
    { entry_id: "b", src: "keep second" },
    { entry_id: "c", src: "excluded" },
  ];
  const filter = () => ({ keyword: "keep", scope: "all" as const, is_regex: false });
  let table!: ReturnType<typeof useQualityRuleTable<(typeof rows)[number], "all">>;
  function Probe({ statistics }: { statistics: QualityRuleStatisticsCacheSnapshot }) {
    const build = useCallback(
      (filter_state: ReturnType<typeof filter>, sort_state: AppTableSortState | null) =>
        build_quality_rule_filter_result({
          entries: rows,
          filter_state,
          sort_state,
          hit_state: statistics,
          hit_sort_available: canSortQualityRuleStatistics(statistics),
          select_text: (entry) => entry.src,
          compare_entries: () => 0,
        }),
      [statistics],
    );
    table = useQualityRuleTable({
      key: "quality:glossary",
      project_path: "project.lg",
      section_revision: 1,
      loaded: true,
      readonly: false,
      entries: rows,
      create_filter: filter,
      sort_columns,
      statistics,
      build_result: build,
    });
    return null;
  }

  root = createRoot(document.createElement("div"));
  const render = (statistics: QualityRuleStatisticsCacheSnapshot) =>
    act(() => root!.render(<Probe statistics={statistics} />));
  const ids = () => table.filtered_entries.map((r) => r.entry_id);

  render(empty_statistics);
  act(() => table.apply_table_sort_state({ column_id: "hit", direction: "descending" }));
  expect(ids()).toEqual(["a", "b"]);

  const completed: QualityRuleStatisticsCacheSnapshot = {
    ...empty_statistics,
    phase: "current",
    entry_ids: ["a", "b", "c"],
    hits_by_entry_id: { a: 1, b: 5, c: 10 },
  };
  render(completed);
  expect(ids()).toEqual(["b", "a"]);

  render({ ...completed, phase: "failed" });
  expect(ids()).toEqual(["b", "a"]);

  render(empty_statistics);
  expect(ids()).toEqual(["a", "b"]);
  expect(table.sort_state).toEqual({ column_id: "hit", direction: "descending" });

  render({ ...completed, hits_by_entry_id: { a: 8, b: 1 } });
  expect(ids()).toEqual(["a", "b"]);
});
