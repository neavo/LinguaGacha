import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProofreadingFilterDialog } from "./proofreading-filter-dialog";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/widgets/tooltip", () => ({
  Tooltip: (p: { children?: ReactNode; render?: ReactNode }) => <>{p.render ?? p.children}</>,
  TooltipTrigger: (p: { children?: ReactNode; render?: ReactNode }) => (
    <>{p.render ?? p.children}</>
  ),
  TooltipContent: (p: { children?: ReactNode; render?: ReactNode }) => (
    <>{p.render ?? p.children}</>
  ),
}));

const base_filters = { outcomes: [], glossary_entry_ids: [], include_without_glossary_miss: true };
const base_panel = {
  available_outcomes: ["CUSTOM"],
  outcome_count_by_code: { CUSTOM: 2 },
  glossary_term_entries: [],
  without_glossary_miss_count: 0,
};

describe("ProofreadingFilterDialog", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render_dialog(
    props: Partial<ComponentProps<typeof ProofreadingFilterDialog>> = {},
  ): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        <ProofreadingFilterDialog
          open
          filters={base_filters}
          panel={base_panel}
          loading={false}
          on_change={props.on_change ?? vi.fn()}
          on_confirm={async () => {}}
          on_close={() => {}}
          {...props}
        />,
      );
    });
    return document.querySelector<HTMLDivElement>('[role="dialog"]')!;
  }

  it("结果切换不篡改输入、分组三态批量切换子项、同文案术语按 entry_id 独立切换", async () => {
    const on_change = vi.fn();
    const rendered = await render_dialog({
      on_change,
      filters: { ...base_filters, outcomes: ["NO_WARNING", "NONE"] },
      panel: {
        ...base_panel,
        available_outcomes: ["NO_WARNING", "FOREIGN_CHAR_RESIDUE", "NONE", "EXCLUDED"],
        outcome_count_by_code: { NO_WARNING: 2, FOREIGN_CHAR_RESIDUE: 1, NONE: 4, EXCLUDED: 5 },
        glossary_term_entries: [
          { entry_id: "first", src: "HP", dst: "生命值", count: 1 },
          { entry_id: "second", src: "HP", dst: "生命值", count: 2 },
        ],
      },
    });

    const translated = rendered.querySelector<HTMLButtonElement>(
      '[role="checkbox"][aria-label^="proofreading_page.filter.translated_group"]',
    )!;
    const unfinished = rendered.querySelector(
      '[role="checkbox"][aria-label^="proofreading_page.filter.unfinished_group"]',
    );
    const not_required = rendered.querySelector(
      '[role="checkbox"][aria-label^="proofreading_page.filter.not_required_group"]',
    );
    expect([
      translated.getAttribute("aria-checked"),
      unfinished?.getAttribute("aria-checked"),
      not_required?.getAttribute("aria-checked"),
    ]).toEqual(["mixed", "true", "false"]);

    await act(async () => translated.click());
    expect(on_change).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcomes: ["NO_WARNING", "NONE", "FOREIGN_CHAR_RESIDUE"] }),
    );
    expect(base_filters.outcomes).toEqual([]);

    const terms = [...rendered.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes("HP -> 生命值"),
    );
    await act(async () => terms[1]?.click());
    expect(on_change).toHaveBeenLastCalledWith(
      expect.objectContaining({ glossary_entry_ids: ["second"] }),
    );
  });

  it.each([
    { ids: [], include_without: false, checked: "false" },
    { ids: ["first"], include_without: true, checked: "mixed" },
    { ids: ["first", "second"], include_without: true, checked: "true" },
  ])(
    "术语组 $checked 三态切换，搜索过滤不缩小全选范围",
    async ({ ids, include_without, checked }) => {
      const on_change = vi.fn();
      const rendered = await render_dialog({
        on_change,
        filters: {
          outcomes: ["NONE"],
          glossary_entry_ids: ids,
          include_without_glossary_miss: include_without,
        },
        panel: {
          ...base_panel,
          glossary_term_entries: [
            { entry_id: "first", src: "HP", dst: "生命值", count: 2 },
            { entry_id: "second", src: "MP", dst: "魔力", count: 1 },
          ],
        },
      });
      const group = rendered.querySelector<HTMLButtonElement>(
        '[role="checkbox"][aria-label^="proofreading_page.filter.glossary_detail"]',
      )!;
      expect(group.getAttribute("aria-checked")).toBe(checked);

      const input = rendered.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "HP",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(rendered.textContent).not.toContain("MP -> 魔力");

      await act(async () => group.click());
      expect(on_change).toHaveBeenLastCalledWith({
        outcomes: ["NONE"],
        glossary_entry_ids: checked === "true" ? [] : ["first", "second"],
        include_without_glossary_miss: checked !== "true",
      });
    },
  );
});
