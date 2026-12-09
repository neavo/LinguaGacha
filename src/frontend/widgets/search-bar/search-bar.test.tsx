import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { SearchBar, type SearchBarScopeOption } from "@frontend/widgets/search-bar/search-bar";

type TestScope = "all" | "src";
const SCOPE_OPTIONS: SearchBarScopeOption<TestScope>[] = [
  { value: "all", label: "全部" },
  { value: "src", label: "原文" },
];

describe("SearchBar", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const on_replace_next = vi.fn();
  const on_replace_all = vi.fn();

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    on_replace_next.mockReset();
    on_replace_all.mockReset();
  });

  async function render(
    options: {
      variant?: "filter" | "replace";
      invalid_message?: string | null;
      keyword?: string;
      replace_actions_disabled?: boolean;
      replace_text?: string;
      search_disabled?: boolean;
    } = {},
  ) {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <TooltipProvider>
          <SearchBar<TestScope>
            aria-label="搜索工具栏"
            keyword={options.keyword ?? "苹果"}
            placeholder="搜索"
            clear_label="清空搜索"
            invalid_message={options.invalid_message ?? null}
            search_disabled={options.search_disabled}
            on_keyword_change={() => undefined}
            {...(options.variant === "filter"
              ? { variant: "filter" as const }
              : {
                  variant: "replace" as const,
                  replace_text: options.replace_text ?? "梨",
                  replace_placeholder: "替换为",
                  replace_clear_label: "清空替换",
                  replace_actions_disabled: options.replace_actions_disabled === true,
                  on_replace_text_change: () => undefined,
                  replace_next_label: "替换当前",
                  replace_all_label: "全部替换",
                  on_replace_next,
                  on_replace_all,
                })}
            scope={{
              value: "all",
              button_label: "范围",
              tooltip: "当前范围",
              options: SCOPE_OPTIONS,
              on_change: () => undefined,
            }}
            regex={{ value: false, label: "正则", tooltip: "正则开关", on_change: () => undefined }}
          />
        </TooltipProvider>,
      ),
    );
  }

  const input = (placeholder: string) =>
    container!.querySelector<HTMLInputElement>(`input[placeholder='${placeholder}']`)!;
  const btn = (label: string) =>
    container!.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`)!;
  const expect_submit_disabled = (disabled: boolean) => {
    expect(btn("替换当前").disabled).toBe(disabled);
    expect(btn("全部替换").disabled).toBe(disabled);
  };

  it("仅向容器传递 DOM 属性，并按 search/replace 锁独立控制可编辑区域", async () => {
    for (const variant of ["filter", "replace"] as const) {
      await render({ variant });
      const section = container!.querySelector('[role="search"]')!;
      expect(section.getAttribute("aria-label")).toBe("搜索工具栏");
      for (const attr of ["variant", "keyword", "replace_text"]) {
        expect(section.hasAttribute(attr)).toBe(false);
      }
    }

    await render({ search_disabled: true, replace_actions_disabled: true });
    expect(input("搜索").disabled).toBe(true);
    expect(btn("清空搜索").disabled).toBe(true);
    expect(input("替换为").disabled).toBe(false);
    expect_submit_disabled(true);

    await render({ replace_actions_disabled: true });
    expect(input("搜索").disabled).toBe(false);
    expect(input("替换为").disabled).toBe(false);
    expect_submit_disabled(true);
  });

  it("空白关键词与正则错误禁用替换提交，空替换文本允许提交删除匹配", async () => {
    await render({ keyword: "   ", replace_text: "梨" });
    expect_submit_disabled(true);

    await render({ keyword: "(", replace_text: "梨", invalid_message: "正则无效" });
    expect_submit_disabled(true);

    await render({ keyword: "苹果", replace_text: "" });
    expect_submit_disabled(false);
    await act(async () => {
      btn("替换当前").click();
      btn("全部替换").click();
    });
    expect(on_replace_next).toHaveBeenCalledOnce();
    expect(on_replace_all).toHaveBeenCalledOnce();
  });
});
