import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProofreadingTable } from "@frontend/pages/proofreading-page/components/proofreading-table";
import type { ProofreadingClientItem } from "@shared/proofreading/proofreading-types";
import { TooltipProvider } from "@frontend/widgets/tooltip";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string, params?: Record<string, string>) => params?.VALUE ?? key }),
}));
vi.mock("@tanstack/react-virtual", async (import_original) => {
  const actual = await import_original<typeof import("@tanstack/react-virtual")>();
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) =>
      actual.useVirtualizer({
        ...options,
        observeElementRect: (_instance, callback) => callback({ width: 800, height: 600 }),
      }),
  };
});

function make_item(overrides: Partial<ProofreadingClientItem> = {}): ProofreadingClientItem {
  return {
    item_id: 1,
    row_id: "1",
    file_path: "chapter.txt",
    internal_file_path: null,
    row_number: 1,
    src: "原文第一行\n  原文第二行",
    dst: "译文",
    name_src: "完整角色姓名",
    name_dst: "爱丽丝",
    status: "PROCESSED",
    warnings: [],
    glossary_applications: [],
    ...overrides,
  };
}

describe("ProofreadingTable", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.useRealTimers();
  });

  async function render_table(
    item: ProofreadingClientItem,
    opts: {
      readonly?: boolean;
      selected_row_ids?: string[];
      on_open_edit?: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
      on_selection_change?: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
      on_retranslate?: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
    } = {},
  ): Promise<void> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        <TooltipProvider>
          <ProofreadingTable
            items={[item]}
            visible_row_count={1}
            sort_state={null}
            selected_row_ids={opts.selected_row_ids ?? []}
            active_row_id={item.row_id}
            anchor_row_id={null}
            retranslating_row_ids={[]}
            readonly={opts.readonly ?? false}
            get_row_at_index={(i) => (i === 0 ? item : undefined)}
            get_row_id_at_index={(i) => (i === 0 ? item.row_id : undefined)}
            resolve_row_index={(id) => (id === item.row_id ? 0 : undefined)}
            resolve_row_index_async={async () => undefined}
            resolve_row_ids_range={async () => []}
            on_visible_range_change={() => {}}
            scroll_to_row={null}
            preserve_scroll_anchor={{ row_id: null, revision: 0 }}
            on_sort_change={() => {}}
            on_selection_change={opts.on_selection_change ?? (() => {})}
            on_selection_error={() => {}}
            on_open_edit={opts.on_open_edit ?? (() => {})}
            on_request_retranslate_row_ids={opts.on_retranslate ?? (() => {})}
            on_request_clear_translation_row_ids={() => {}}
            on_request_set_translation_status_row_ids={() => {}}
          />
        </TooltipProvider>,
      );
    });
  }

  it.each(["editable", "readonly"] as const)(
    "右键菜单按 %s 权限展示动作并透传多选目标",
    async (kind) => {
      vi.useFakeTimers();
      const item = make_item();
      const on_retranslate = vi.fn();
      await render_table(item, {
        readonly: kind === "readonly",
        selected_row_ids: ["1", "2"],
        on_retranslate,
      });

      await act(async () => {
        container!
          .querySelector('.app-table__table--body [data-row-index="0"]')!
          .dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
          );
      });
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      for (const action of ["retranslate", "clear_translation", "set_translation_status"]) {
        expect(items.some((el) => el.textContent === `proofreading_page.action.${action}`)).toBe(
          kind === "editable",
        );
      }
      if (kind === "editable") {
        await act(async () => {
          items.find((el) => el.textContent === "proofreading_page.action.retranslate")!.click();
          vi.runAllTimers();
        });
        expect(on_retranslate).toHaveBeenCalledWith(["1", "2"], "1");
      }
    },
  );

  it("姓名与正文预览入口通过统一提示展示全文、隔离行选择/双击，空文本省略预览按钮", async () => {
    vi.useFakeTimers();
    const on_open_edit = vi.fn();
    const on_selection_change = vi.fn();
    await render_table(make_item(), { on_open_edit, on_selection_change });

    const name = container!.querySelector<HTMLElement>(".proofreading-page__table-name-badge")!;
    expect(name.hasAttribute("title")).toBe(false);
    await act(async () => {
      name.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toBe("完整角色姓名");

    const cell = container!.querySelector<HTMLElement>(".proofreading-page__table-source-cell")!;
    const text = cell.querySelector<HTMLElement>(".proofreading-page__table-text")!;
    expect(text.textContent).not.toContain("\n");

    const trigger = cell.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      trigger.focus();
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="tooltip"][data-open]')?.textContent).toBe(
      "原文第一行\n  原文第二行",
    );

    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      trigger.click();
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="tooltip"][data-open]')).toBeNull();
    expect(on_selection_change).not.toHaveBeenCalled();
    expect(on_open_edit).not.toHaveBeenCalled();

    await act(async () => text.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(on_open_edit).toHaveBeenCalledWith("1");

    await render_table(make_item({ src: "", dst: "" }));
    expect(container!.querySelector(".proofreading-page__table-text-line button")).toBeNull();
  });
});
