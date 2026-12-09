import { type JSX, act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DragDropManager, DragEndEvent, DragOverEvent, DragStartEvent } from "@dnd-kit/react";

const test_state = vi.hoisted(() => ({
  virtual_item_indices: null as number[] | null,
  measure: vi.fn(),
  scrollToIndex: vi.fn(),
  on_drag_start: null as ((event: DragStartEvent) => void) | null,
  on_drag_over: null as ((event: DragOverEvent) => void) | null,
  on_drag_end: null as ((event: DragEndEvent) => void) | null,
}));

vi.mock("@dnd-kit/react", async (import_original) => {
  const actual = await import_original<typeof import("@dnd-kit/react")>();
  const mod = {
    ...actual,
    DragDropProvider: (props: {
      children?: ReactNode;
      onDragStart?: (event: DragStartEvent, manager: DragDropManager) => void;
      onDragOver?: (event: DragOverEvent) => void;
      onDragEnd?: (event: DragEndEvent) => void;
    }) => {
      test_state.on_drag_start = (event) =>
        props.onDragStart?.(event, { actions: { stop: vi.fn() } } as unknown as DragDropManager);
      test_state.on_drag_over = props.onDragOver ?? null;
      test_state.on_drag_end = props.onDragEnd ?? null;
      return props.children;
    },
    DragOverlay: (props: { children?: ReactNode }) => props.children,
  };
  return { ...mod, default: mod };
});

vi.mock("@dnd-kit/react/sortable", () => {
  const mod = { useSortable: () => ({ isDragSource: false, ref: () => {}, handleRef: () => {} }) };
  return { ...mod, default: mod };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: {
    count: number;
    estimateSize: () => number;
    getScrollElement: () => HTMLElement | null;
    getItemKey?: (index: number) => string | number;
  }) => {
    const h = options.estimateSize();
    const indices =
      test_state.virtual_item_indices ?? Array.from({ length: options.count }, (_, i) => i);
    return {
      getVirtualItems: () =>
        indices.map((index) => ({
          index,
          key: options.getItemKey?.(index) ?? index,
          start: index * h,
          end: (index + 1) * h,
          size: h,
        })),
      getTotalSize: () => options.count * h,
      measure: test_state.measure,
      scrollToIndex: (...args: [number, { align: "auto" | "start" }]) => {
        if (options.getScrollElement() !== null) test_state.scrollToIndex(...args);
      },
    };
  },
}));

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import { AppTable } from "@frontend/widgets/app-table/app-table";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { AppContextMenuItem } from "@frontend/widgets/app-context-menu";
import type {
  AppTableColumn,
  AppTableRowModel,
  AppTableSelectionChange,
  AppTableSortState,
} from "@frontend/widgets/app-table/app-table-types";

type TestRow = { id: string; label: string };

class TestResizeObserver {
  static instances: TestResizeObserver[] = [];
  readonly callback: () => void;
  readonly targets: Element[] = [];
  constructor(callback: () => void) {
    this.callback = callback;
    TestResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {}
}

const base_columns = (): AppTableColumn<TestRow>[] => [
  { kind: "data", id: "label", title: "名称", render_cell: ({ row }) => <span>{row.label}</span> },
];
const drag_columns = (inline = false): AppTableColumn<TestRow>[] =>
  inline
    ? base_columns().map((c) => ({ ...c, drag_handle: true }))
    : [{ kind: "drag", id: "drag" }, ...base_columns()];

const make_rows = (count: number): TestRow[] =>
  Array.from({ length: count }, (_, i) => ({ id: `row-${i}`, label: `Row ${i}` }));
const abc_rows = (): TestRow[] => [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
  { id: "c", label: "Gamma" },
];

function make_table(overrides?: Partial<Parameters<typeof AppTable<TestRow>>[0]>): JSX.Element {
  return (
    <AppTable
      rows={[{ id: "a", label: "Alpha" }]}
      columns={base_columns()}
      selection_mode="multiple"
      selected_row_ids={[]}
      active_row_id={null}
      anchor_row_id={null}
      sort_state={null}
      get_row_id={(row) => row.id}
      on_selection_change={() => {}}
      on_sort_change={() => {}}
      {...overrides}
    />
  );
}

function make_remote_model(args: {
  rows: TestRow[];
  loaded_indices: number[];
  resolve_row_ids_range?: (range: { start: number; count: number }) => string[] | Promise<string[]>;
  resolve_row_index_async?: (row_id: string) => Promise<number | undefined>;
  on_visible_range_change?: (range: { start: number; count: number }) => void;
}): AppTableRowModel<TestRow> {
  const loaded = new Set(args.loaded_indices);
  return {
    row_count: args.rows.length,
    loaded_row_ids: args.loaded_indices.flatMap((i) => args.rows[i]?.id ?? []),
    get_row_at_index: (i) => (loaded.has(i) ? args.rows[i] : undefined),
    get_row_id_at_index: (i) => (loaded.has(i) ? args.rows[i]?.id : undefined),
    resolve_row_index: (row_id) => {
      const i = args.rows.findIndex((r) => r.id === row_id);
      return i >= 0 && loaded.has(i) ? i : undefined;
    },
    ...(args.resolve_row_ids_range ? { resolve_row_ids_range: args.resolve_row_ids_range } : {}),
    ...(args.resolve_row_index_async
      ? { resolve_row_index_async: args.resolve_row_index_async }
      : {}),
    ...(args.on_visible_range_change
      ? { on_visible_range_change: args.on_visible_range_change }
      : {}),
  };
}

const get_host = (c: HTMLElement) => c.querySelector<HTMLDivElement>(".app-table__scroll-host")!;
const get_viewport = (c: HTMLElement) => c.querySelector<HTMLElement>(".app-table__viewport")!;
const read_labels = (c: HTMLElement) =>
  Array.from(c.querySelectorAll(".app-table__table--body .app-table__row")).map(
    (row) =>
      row.querySelector(".app-table__cell-content")?.textContent ??
      row.querySelector(".app-table__body-cell:not(.app-table__drag-cell)")?.textContent ??
      "",
  );
const read_handles = (c: HTMLElement) => [
  ...c.querySelectorAll<HTMLButtonElement>(".app-table__table--body .app-table__drag-indicator"),
];
const read_numbers = (c: HTMLElement) =>
  read_handles(c).map((h) => h.querySelector(".app-table__drag-row-index")?.textContent ?? "");
const get_menu_item = (label: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (el) => el.textContent === label,
  )!;

async function open_row_menu(c: HTMLElement, row_index: number): Promise<void> {
  const row = c.querySelector<HTMLElement>(
    `.app-table__table--body [data-row-index="${row_index}"]`,
  )!;
  await act(async () =>
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
    ),
  );
}

function drag_row(from_id: string, to_id: string, canceled = false): void {
  act(() =>
    test_state.on_drag_start?.({ operation: { source: { id: from_id } } } as DragStartEvent),
  );
  act(() =>
    test_state.on_drag_over?.({
      operation: { source: { id: from_id }, target: { id: to_id } },
    } as DragOverEvent),
  );
  act(() =>
    test_state.on_drag_end?.({
      canceled,
      operation: { source: { id: from_id }, target: { id: to_id } },
    } as DragEndEvent),
  );
}

function mock_rect(el: Element, top: number): void {
  el.getBoundingClientRect = () =>
    ({
      x: 0,
      y: top,
      top,
      left: 0,
      right: 100,
      bottom: top + 36,
      width: 100,
      height: 36,
      toJSON: () => ({}),
    }) as DOMRect;
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

describe("AppTable", () => {
  let roots: Root[] = [];
  let containers: HTMLDivElement[] = [];

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    TestResizeObserver.instances = [];
    test_state.virtual_item_indices = null;
    test_state.measure.mockClear();
    test_state.scrollToIndex.mockClear();
    test_state.on_drag_start = null;
    test_state.on_drag_over = null;
    test_state.on_drag_end = null;
  });

  function unmount_all() {
    roots.forEach((r) => act(() => r.unmount()));
    containers.forEach((c) => c.remove());
    roots = [];
    containers = [];
  }

  afterEach(() => {
    unmount_all();
    vi.unstubAllGlobals();
  });

  async function mount(element: JSX.Element) {
    unmount_all();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
      await Promise.resolve();
    });
    roots.push(root);
    containers.push(container);
    return { container, root };
  }

  it("排序按钮按升序、降序、清除循环并提示下一次动作", async () => {
    const changed = vi.fn();
    function SortProbe() {
      const [sort_state, set_sort_state] = useState<AppTableSortState | null>(null);
      return make_table({
        columns: [
          {
            kind: "data",
            id: "label",
            title: "名称",
            sortable: {},
            render_cell: ({ row }) => row.label,
          },
        ],
        sort_state,
        on_sort_change: (next) => {
          changed(next);
          set_sort_state(next);
        },
      });
    }
    const { container } = await mount(<SortProbe />);
    for (const action of ["ascending", "descending", "clear"] as const) {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(`button[aria-label="app.sort.${action}"]`)!
          .click(),
      );
    }
    expect(changed.mock.calls).toEqual([
      [{ column_id: "label", direction: "ascending" }],
      [{ column_id: "label", direction: "descending" }],
      [null],
    ]);
    expect(container.querySelector('[aria-label="app.sort.ascending"]')).not.toBeNull();
  });

  it("双击与 Enter 共用激活入口（含远端离窗活动行），修饰键/输入法/行内输入不误触", async () => {
    const on_activate = vi.fn();
    const on_selection = vi.fn();
    const { container, root } = await mount(
      make_table({
        rows: abc_rows(),
        selected_row_ids: ["a", "b"],
        active_row_id: "b",
        on_row_activate: on_activate,
        on_selection_change: on_selection,
      }),
    );
    const host = get_host(container);
    await act(async () => {
      host.focus();
      host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      container
        .querySelector('[data-row-index="2"]')!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(on_activate.mock.calls).toEqual([["b"], ["c"]]);
    expect(on_selection).not.toHaveBeenCalled();

    // 远端活动行离开加载窗口后仍可按身份激活。
    const rows = abc_rows();
    await act(async () =>
      root.render(
        make_table({
          rows: [rows[0]!],
          row_model: make_remote_model({ rows, loaded_indices: [0] }),
          active_row_id: "b",
          on_row_activate: on_activate,
        }),
      ),
    );
    await act(async () =>
      host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(on_activate).toHaveBeenLastCalledWith("b");

    // 修饰键、组词、重复键与行内输入框均交给原控件。
    on_activate.mockClear();
    await act(async () =>
      root.render(
        make_table({
          active_row_id: "a",
          on_row_activate: on_activate,
          columns: [{ kind: "data", id: "input", title: "正文", render_cell: () => <input /> }],
        }),
      ),
    );
    await act(async () => {
      for (const mod of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { shiftKey: true },
        { isComposing: true },
        { repeat: true },
      ]) {
        host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...mod }));
      }
      container
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(on_activate).not.toHaveBeenCalled();
  });

  it("Enter 打开弹窗后按 Esc 归还表格焦点并继续方向键导航", async () => {
    function TableDialog() {
      const [open, set_open] = useState(false);
      const [sel, set_sel] = useState<AppTableSelectionChange>({
        selected_row_ids: ["a"],
        active_row_id: "a",
        anchor_row_id: "a",
      });
      return (
        <>
          {make_table({
            rows: abc_rows(),
            ...sel,
            on_selection_change: set_sel,
            on_row_activate: () => set_open(true),
          })}
          <AppPageDialog open={open} size="sm" onClose={() => set_open(false)}>
            <input />
          </AppPageDialog>
        </>
      );
    }
    const { container } = await mount(<TableDialog />);
    const host = get_host(container);
    await act(async () => {
      host.focus();
      host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    await flush();
    expect(document.activeElement).toBe(host);
    await act(async () =>
      host.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    expect(container.querySelector('[data-active="true"]')?.textContent).toBe("Beta");
  });

  it("支持点击、Shift+方向键、Cmd+A 本地全选，隔离行内控件与滚动条槽位并同步表头滚动条宽", async () => {
    const on_selection = vi.fn();
    const { container, root } = await mount(
      make_table({
        rows: abc_rows(),
        selected_row_ids: ["b"],
        active_row_id: "b",
        anchor_row_id: "b",
        box_selection_enabled: true,
        on_selection_change: on_selection,
      }),
    );
    const host = get_host(container);
    const viewport = get_viewport(container);

    await act(async () => {
      host.focus();
      host.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true }),
      );
    });
    expect(on_selection).toHaveBeenLastCalledWith({
      selected_row_ids: ["b", "c"],
      active_row_id: "c",
      anchor_row_id: "b",
    });

    act(() => {
      container
        .querySelector('[data-row-index="0"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(on_selection).toHaveBeenLastCalledWith({
      selected_row_ids: ["a"],
      active_row_id: "a",
      anchor_row_id: "a",
    });

    host.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a", metaKey: true }));
    await flush();
    expect(on_selection).toHaveBeenLastCalledWith({
      selected_row_ids: ["a", "b", "c"],
      active_row_id: "b",
      anchor_row_id: "b",
    });

    // 滚动条槽位不启动框选，表体区域启动框选，表头宽度变量跟随 ResizeObserver。
    mock_rect(viewport, 0);
    Object.defineProperty(viewport, "offsetWidth", { configurable: true, value: 100 });
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 91 });
    act(() =>
      TestResizeObserver.instances
        .filter((o) => o.targets.includes(viewport))
        .forEach((o) => o.callback()),
    );
    expect(
      container
        .querySelector<HTMLElement>(".app-table")!
        .style.getPropertyValue("--app-table-scrollbar-width"),
    ).toBe("9px");

    act(() => {
      viewport.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 95, clientY: 1 }),
      );
    });
    expect(container.querySelector(".app-table__selection-box")).toBeNull();
    act(() => {
      viewport.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 50, clientY: 1 }),
      );
    });
    expect(container.querySelector(".app-table__selection-box")).not.toBeNull();

    // 行内交互标记同时阻止行点击和框选。
    on_selection.mockClear();
    await act(async () =>
      root.render(
        make_table({
          columns: [
            {
              kind: "data",
              id: "action",
              title: "操作",
              render_cell: () => (
                <button
                  data-app-table-ignore-row-click="true"
                  data-app-table-ignore-box-select="true"
                >
                  操作
                </button>
              ),
            },
          ],
          on_selection_change: on_selection,
        }),
      ),
    );
    const btn = container.querySelector("button")!;
    act(() => {
      btn.click();
      btn.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 1, clientY: 1 }),
      );
    });
    expect(on_selection).not.toHaveBeenCalled();
  });

  it("远程 row_model 按索引读取并去重上报可见范围，支持跨窗口 Shift 范围选与 Ctrl+A 全选", async () => {
    const rows = make_rows(5);
    const on_visible = vi.fn();
    const on_selection = vi.fn();
    const resolve_range = vi.fn((r: { start: number; count: number }) =>
      rows.slice(r.start, r.start + r.count).map((row) => row.id),
    );
    test_state.virtual_item_indices = [0];
    const model_0 = make_remote_model({
      rows,
      loaded_indices: [0],
      resolve_row_ids_range: resolve_range,
      on_visible_range_change: on_visible,
    });
    const { container, root } = await mount(
      make_table({
        rows: [],
        columns: drag_columns(),
        row_model: model_0,
        on_selection_change: on_selection,
      }),
    );
    expect(read_numbers(container)).toEqual(["1"]);
    expect(on_visible).toHaveBeenCalledTimes(1);

    // 可见范围未变时重渲染不重复上报。
    await act(async () =>
      root.render(
        make_table({
          rows: [],
          columns: drag_columns(),
          row_model: model_0,
          selected_row_ids: ["row-0"],
          on_selection_change: on_selection,
        }),
      ),
    );
    expect(on_visible).toHaveBeenCalledTimes(1);

    // Ctrl+A 选中全量视图。
    get_host(container).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "a", ctrlKey: true }),
    );
    await flush();
    expect(resolve_range).toHaveBeenCalledWith({ start: 0, count: 5 });
    expect(on_selection).toHaveBeenLastCalledWith({
      selected_row_ids: rows.map((r) => r.id),
      active_row_id: "row-0",
      anchor_row_id: "row-0",
    });

    // 点击锚点后跨窗口 Shift 点击选中完整范围。
    act(() => {
      container
        .querySelector('[data-row-index="0"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    test_state.virtual_item_indices = [4];
    await act(async () =>
      root.render(
        make_table({
          rows: [],
          row_model: make_remote_model({
            rows,
            loaded_indices: [4],
            resolve_row_ids_range: resolve_range,
          }),
          selected_row_ids: ["row-0"],
          active_row_id: "row-0",
          anchor_row_id: "row-0",
          on_selection_change: on_selection,
        }),
      ),
    );
    act(() => {
      container
        .querySelector('[data-row-index="4"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    await flush();
    expect(on_selection).toHaveBeenLastCalledWith({
      selected_row_ids: rows.map((r) => r.id),
      active_row_id: "row-4",
      anchor_row_id: "row-0",
    });
  });

  it("远程异步选择过期成功/失败静默忽略，当前请求失败保留选区并通知错误回调", async () => {
    test_state.virtual_item_indices = [0];
    const on_selection = vi.fn();
    const on_error = vi.fn();
    const rows = abc_rows();

    for (const outcome of ["resolve", "reject"] as const) {
      on_selection.mockClear();
      on_error.mockClear();
      const pending = Promise.withResolvers<string[]>();
      const { container, root } = await mount(
        make_table({
          rows: [],
          row_model: make_remote_model({
            rows,
            loaded_indices: [0],
            resolve_row_ids_range: () => pending.promise,
          }),
          on_selection_change: on_selection,
          on_selection_error: on_error,
        }),
      );
      get_host(container).dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "a", ctrlKey: true }),
      );
      await act(async () =>
        root.render(
          make_table({
            rows: [],
            row_model: make_remote_model({
              rows: [{ id: "x", label: "Next" }],
              loaded_indices: [0],
            }),
            on_selection_change: on_selection,
            on_selection_error: on_error,
          }),
        ),
      );
      await act(async () => {
        if (outcome === "resolve") pending.resolve(["a", "b"]);
        else pending.reject(new Error("stale"));
        await pending.promise.catch(() => undefined);
      });
      await flush();
      expect(on_selection).not.toHaveBeenCalled();
      expect(on_error).not.toHaveBeenCalled();
    }

    const active_err = new Error("读取失败");
    const { container } = await mount(
      make_table({
        rows: [],
        row_model: make_remote_model({
          rows,
          loaded_indices: [0],
          resolve_row_ids_range: async () => {
            throw active_err;
          },
        }),
        selected_row_ids: ["a"],
        on_selection_change: on_selection,
        on_selection_error: on_error,
      }),
    );
    get_host(container).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "a", ctrlKey: true }),
    );
    await flush();
    expect(on_selection).not.toHaveBeenCalled();
    expect(on_error).toHaveBeenCalledWith(active_err);
  });

  it("拖拽重排乐观呈现并由权威 rows 接管，失败/取消回滚且无变化免提交", async () => {
    for (const inline of [false, true]) {
      const persist = Promise.withResolvers<void>();
      let submitted: string[] = [];
      function ReorderFixture() {
        const [rows, set_rows] = useState(abc_rows);
        return make_table({
          rows,
          columns: drag_columns(inline),
          on_reorder: async (ids) => {
            submitted = ids;
            await persist.promise;
            set_rows(ids.map((id) => rows.find((r) => r.id === id)!));
          },
        });
      }
      const { container } = await mount(<ReorderFixture />);
      drag_row("a", "c");
      expect(submitted).toEqual(["b", "c", "a"]);
      expect(read_labels(container)).toEqual(["Beta", "Gamma", "Alpha"]);
      expect(read_numbers(container)).toEqual(["2", "3", "1"]);
      expect(read_handles(container).every((h) => h.disabled)).toBe(true);

      await act(async () => {
        persist.resolve();
        await persist.promise;
      });
      expect(read_numbers(container)).toEqual(["1", "2", "3"]);
    }

    // 持久化失败恢复原序；取消拖拽恢复原序与浮层；同组无顺序变化不提交。
    const fail_persist = Promise.withResolvers<void>();
    const { container: c_fail } = await mount(
      make_table({
        rows: abc_rows(),
        columns: drag_columns(),
        on_reorder: () => fail_persist.promise,
      }),
    );
    drag_row("a", "c");
    expect(read_labels(c_fail)).toEqual(["Beta", "Gamma", "Alpha"]);
    await act(async () => {
      fail_persist.reject(new Error("save failed"));
      await fail_persist.promise.catch(() => undefined);
    });
    expect(read_labels(c_fail)).toEqual(["Alpha", "Beta", "Gamma"]);

    const save = vi.fn(async () => {});
    const { container: c_cancel } = await mount(
      make_table({
        rows: abc_rows(),
        columns: drag_columns(true),
        selected_row_ids: ["b", "c"],
        on_reorder: save,
      }),
    );
    drag_row("a", "c", true);
    expect(read_numbers(c_cancel)).toEqual(["1", "2", "3"]);
    expect(c_cancel.querySelector(".app-table__drag-overlay")).toBeNull();
    drag_row("b", "c");
    expect(save).not.toHaveBeenCalled();
  });

  it("右键菜单重排支持非连续选区首尾移动、防重入、未选行单移与移至视口外归还焦点", async () => {
    const persist = Promise.withResolvers<void>();
    const on_selection = vi.fn();
    let submitted: string[] = [];
    function MenuFixture() {
      const [rows, set_rows] = useState(abc_rows);
      return make_table({
        rows,
        columns: drag_columns(),
        selected_row_ids: ["c", "a"],
        active_row_id: "c",
        anchor_row_id: "a",
        on_selection_change: on_selection,
        on_reorder: async (ids) => {
          submitted = ids;
          await persist.promise;
          set_rows(ids.map((id) => rows.find((r) => r.id === id)!));
        },
      });
    }
    const { container } = await mount(<MenuFixture />);
    await open_row_menu(container, 2);
    await act(async () => get_menu_item("app.action.move_to_bottom").click());
    expect(submitted).toEqual(["b", "a", "c"]);
    expect(read_labels(container)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(on_selection).not.toHaveBeenCalled();

    // 提交期间菜单与拖拽互斥。
    drag_row("b", "a");
    await open_row_menu(container, 0);
    expect(get_menu_item("app.action.move_to_top").getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      persist.resolve();
      await persist.promise;
    });
    expect(submitted).toEqual(["b", "a", "c"]);

    // 右键未选行仅移该行，后端未更新 rows 时恢复原序。
    const sel2 = vi.fn();
    const { container: c2 } = await mount(
      make_table({
        rows: abc_rows(),
        selected_row_ids: ["a", "b"],
        on_selection_change: sel2,
        on_reorder: async () => {},
      }),
    );
    await open_row_menu(c2, 2);
    await act(async () => get_menu_item("app.action.move_to_top").click());
    expect(sel2).toHaveBeenCalledWith({
      selected_row_ids: ["c"],
      active_row_id: "c",
      anchor_row_id: "c",
    });
    expect(read_labels(c2)).toEqual(["Alpha", "Beta", "Gamma"]);

    // 移至未挂载位置按行身份滚动并归还表格焦点。
    test_state.virtual_item_indices = [0, 1, 2];
    const p3 = Promise.withResolvers<void>();
    const { container: c3 } = await mount(
      make_table({ rows: make_rows(30), on_reorder: () => p3.promise }),
    );
    await open_row_menu(c3, 1);
    await act(async () => get_menu_item("app.action.move_to_bottom").click());
    await vi.waitFor(() => {
      expect(test_state.scrollToIndex).toHaveBeenCalledWith(29, { align: "auto" });
      expect(document.activeElement).toBe(get_host(c3));
    });
    await act(async () => {
      p3.resolve();
      await p3.promise;
    });
  });

  it("排序/只读/远程/全选均禁用重排；无重排能力时右键菜单仅显示业务项并传裁决目标", async () => {
    const rows = abc_rows();
    const restrictions = [
      { sort_state: { column_id: "label", direction: "ascending" as const } },
      { reorder_disabled: true },
      { row_model: make_remote_model({ rows, loaded_indices: [0, 1, 2] }) },
      { selected_row_ids: ["a", "b", "c"] },
    ];
    for (const extra of restrictions) {
      const on_reorder = vi.fn(async () => {});
      const { container } = await mount(
        make_table({ rows, columns: drag_columns(), on_reorder, ...extra }),
      );
      if (!("selected_row_ids" in extra)) {
        expect(read_handles(container).every((h) => h.disabled)).toBe(true);
      }
      await open_row_menu(container, 1);
      for (const target of ["top", "bottom"]) {
        const item = get_menu_item(`app.action.move_to_${target}`);
        expect(item.getAttribute("aria-disabled")).toBe("true");
        await act(async () => item.click());
      }
      expect(on_reorder).not.toHaveBeenCalled();
    }

    const on_action = vi.fn();
    const { container } = await mount(
      make_table({
        rows,
        selected_row_ids: ["a", "c"],
        render_row_context_menu_items: (p) => (
          <AppContextMenuItem onClick={() => on_action(p.target_row_ids)}>编辑</AppContextMenuItem>
        ),
      }),
    );
    await open_row_menu(container, 2);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(
      "app.action.move_to_",
    );
    await act(async () => get_menu_item("编辑").click());
    expect(on_action).toHaveBeenCalledWith(["a", "c"]);
  });

  it("scroll_to_row 支持本地与远端异步定位、版本更新重定位且忽略过期异步返回", async () => {
    test_state.virtual_item_indices = [0];
    const rows = make_rows(3);
    const { root } = await mount(
      make_table({ rows, scroll_to_row: { row_id: "row-2", revision: 1 } }),
    );
    expect(test_state.scrollToIndex).toHaveBeenLastCalledWith(2, { align: "start" });

    await act(async () =>
      root.render(make_table({ rows, scroll_to_row: { row_id: "row-1", revision: 1 } })),
    );
    await act(async () =>
      root.render(make_table({ rows, scroll_to_row: { row_id: "row-1", revision: 2 } })),
    );
    expect(test_state.scrollToIndex).toHaveBeenCalledTimes(3);

    test_state.scrollToIndex.mockClear();
    const stale = Promise.withResolvers<number | undefined>();
    const { root: r2 } = await mount(
      make_table({
        rows: [rows[0]!],
        row_model: make_remote_model({
          rows,
          loaded_indices: [0],
          resolve_row_index_async: () => stale.promise,
        }),
        scroll_to_row: { row_id: "row-2", revision: 0 },
      }),
    );
    await act(async () =>
      r2.render(
        make_table({
          rows: [rows[0]!],
          row_model: make_remote_model({ rows, loaded_indices: [1] }),
          scroll_to_row: { row_id: "row-1", revision: 1 },
        }),
      ),
    );
    expect(test_state.scrollToIndex).toHaveBeenCalledExactlyOnceWith(1, { align: "start" });
    stale.resolve(2);
    await flush();
    expect(test_state.scrollToIndex).toHaveBeenCalledTimes(1);
  });

  it("preserve_scroll_anchor 恢复已挂载与未挂载锚点偏移，锚点消失时不写错位置", async () => {
    test_state.virtual_item_indices = [10];
    const rows = make_rows(20);
    const { container, root } = await mount(
      make_table({ rows, preserve_scroll_anchor: { row_id: null, revision: 0 } }),
    );
    const vp1 = get_viewport(container);
    Object.defineProperty(vp1, "clientHeight", { value: 72, configurable: true });
    vp1.scrollTop = 200;
    mock_rect(vp1, 100);
    mock_rect(container.querySelector('[data-row-index="10"]')!, 112);

    await act(async () =>
      root.render(make_table({ rows, preserve_scroll_anchor: { row_id: "row-10", revision: 1 } })),
    );
    vp1.scrollTop = 0;
    await act(async () =>
      root.render(
        make_table({
          rows: rows.map((r) => ({ ...r, label: `${r.label} updated` })),
          preserve_scroll_anchor: { row_id: "row-10", revision: 1 },
        }),
      ),
    );
    expect(vp1.scrollTop).toBe(348);

    // 未挂载锚点按 row_height 恢复，锚点消失保持 0 不误写。
    test_state.virtual_item_indices = [0];
    const model = make_remote_model({ rows, loaded_indices: [0, 10] });
    const { container: c2, root: r2 } = await mount(
      make_table({
        rows: [],
        row_model: model,
        row_height: 40,
        preserve_scroll_anchor: { row_id: null, revision: 0 },
      }),
    );
    const vp2 = get_viewport(c2);
    Object.defineProperty(vp2, "clientHeight", { value: 100, configurable: true });
    vp2.scrollTop = 300;
    await act(async () =>
      r2.render(
        make_table({
          rows: [],
          row_model: model,
          row_height: 40,
          preserve_scroll_anchor: { row_id: "row-10", revision: 1 },
        }),
      ),
    );
    vp2.scrollTop = 0;
    await act(async () =>
      r2.render(
        make_table({
          rows: [],
          row_model: model,
          row_height: 40,
          preserve_scroll_anchor: { row_id: "row-10", revision: 1 },
        }),
      ),
    );
    expect(vp2.scrollTop).toBe(300);

    await act(async () =>
      r2.render(
        make_table({
          rows: [],
          row_model: model,
          row_height: 40,
          preserve_scroll_anchor: { row_id: "row-10", revision: 2 },
        }),
      ),
    );
    vp2.scrollTop = 0;
    await act(async () =>
      r2.render(
        make_table({
          rows: [],
          row_model: make_remote_model({ rows, loaded_indices: [0] }),
          row_height: 40,
          preserve_scroll_anchor: { row_id: "row-10", revision: 2 },
        }),
      ),
    );
    expect(vp2.scrollTop).toBe(0);
  });
});
