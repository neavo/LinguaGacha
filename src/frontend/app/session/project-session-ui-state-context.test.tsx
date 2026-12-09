import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolve_project_session_table_restore_scroll_row_id,
  useProjectSessionTableUiState,
  useProjectSessionUiState,
  type ProjectSessionTableUiState,
} from "./project-session-ui-state-context";

type SortState = { column_id: string | null };
type TableUiState = ProjectSessionTableUiState<{ keyword: string }, SortState>;

const projects = vi.hoisted(() => ({
  active: "first" as "first" | "second",
  first: { pageUi: new Map() },
  second: { pageUi: new Map() },
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({ active_project: projects[projects.active] }),
}));

describe("project-session-ui-state", () => {
  afterEach(() => {
    projects.active = "first";
    projects.first.pageUi.clear();
    projects.second.pageUi.clear();
  });

  it("按工程隔离页面状态，恢复并写回表格筛选、排序和选区", async () => {
    let ui!: ReturnType<typeof useProjectSessionUiState>;
    let table!: ReturnType<typeof useProjectSessionTableUiState<{ keyword: string }, SortState>>;
    function Probe({ with_table }: { with_table: boolean }) {
      ui = useProjectSessionUiState();
      return with_table ? <TableProbe /> : null;
    }
    function TableProbe() {
      table = useProjectSessionTableUiState<{ keyword: string }, SortState>({
        key: "quality:text_preserve",
        create_default_filter_state: () => ({ keyword: "" }),
        create_default_sort_state: () => ({ column_id: null }),
        clone_filter_state: (s) => ({ ...s }),
        normalize_sort_state: (s) => ({ ...s }),
      });
      return null;
    }

    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<Probe with_table={false} />));
      ui.set_page_ui_state("quality:glossary", "苹果");
      projects.active = "second";
      await act(async () => root.render(<Probe with_table={false} />));
      expect(ui.get_page_ui_state("quality:glossary")).toBeNull();
      ui.set_page_ui_state("quality:glossary", "梨");

      projects.active = "first";
      await act(async () => root.render(<Probe with_table={false} />));
      expect(ui.get_page_ui_state("quality:glossary")).toBe("苹果");

      ui.set_page_ui_state<TableUiState>("quality:text_preserve", {
        filter_state: { keyword: "苹果" },
        sort_state: { column_id: "src" },
        selected_row_ids: ["row-1", "row-2"],
        active_row_id: "row-2",
        anchor_row_id: "row-1",
      });
      await act(async () => root.render(<Probe with_table />));
      expect(table).toMatchObject({
        filter_state: { keyword: "苹果" },
        sort_state: { column_id: "src" },
        restore_scroll_row_id: "row-1",
      });

      await act(async () => {
        table.set_filter_state({ keyword: "梨" });
        table.set_sort_state({ column_id: "statistics" });
        table.set_selection_state({
          selected_row_ids: ["row-3"],
          active_row_id: "row-3",
          anchor_row_id: "row-3",
        });
      });
      expect(ui.get_page_ui_state<TableUiState>("quality:text_preserve")).toEqual({
        filter_state: { keyword: "梨" },
        sort_state: { column_id: "statistics" },
        selected_row_ids: ["row-3"],
        active_row_id: "row-3",
        anchor_row_id: "row-3",
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("多选恢复滚动取首个选中行而非最后激活行", () => {
    expect(
      resolve_project_session_table_restore_scroll_row_id({
        selected_row_ids: ["row-1", "row-2", "row-3"],
        active_row_id: "row-3",
        anchor_row_id: "row-3",
      }),
    ).toBe("row-1");
  });
});
