import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { TooltipProvider } from "@frontend/widgets/tooltip";

import { SearchBar, type SearchBarScopeOption } from "@frontend/widgets/search-bar/search-bar";

type TestScope = "all" | "src";

const SCOPE_OPTIONS: SearchBarScopeOption<TestScope>[] = [
  { value: "all", label: "全部" },
  { value: "src", label: "原文" },
];

type RenderSearchBarOptions = {
  variant?: "filter" | "replace";
  invalid_message?: string | null;
  keyword?: string;
  on_replace_all?: () => void;
  on_replace_next?: () => void;
  replace_actions_disabled?: boolean;
  replace_text?: string;
  search_disabled?: boolean;
};

describe("SearchBar", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let replace_next_calls = 0;
  let replace_all_calls = 0;

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
    }

    container?.remove();
    container = null;
    root = null;
    replace_next_calls = 0;
    replace_all_calls = 0;
  });

  /** 挂载真实搜索栏，分别观察搜索锁与替换提交锁。 */
  async function render_search_bar(options: RenderSearchBarOptions = {}): Promise<void> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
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
                  on_replace_next:
                    options.on_replace_next ??
                    (() => {
                      replace_next_calls += 1;
                    }),
                  on_replace_all:
                    options.on_replace_all ??
                    (() => {
                      replace_all_calls += 1;
                    }),
                })}
            scope={{
              value: "all",
              button_label: "范围",
              tooltip: "当前范围",
              options: SCOPE_OPTIONS,
              on_change: () => undefined,
            }}
            regex={{
              value: false,
              label: "正则",
              tooltip: "正则开关",
              on_change: () => undefined,
            }}
          />
        </TooltipProvider>,
      );
    });
  }

  function query_input(placeholder: string): HTMLInputElement {
    const input = container?.querySelector(`input[placeholder='${placeholder}']`);
    if (!(input instanceof HTMLInputElement)) {
      throw new Error(`缺少输入框：${placeholder}`);
    }
    return input;
  }

  function query_button_by_label(label: string): HTMLButtonElement {
    const button = container?.querySelector(`button[aria-label='${label}']`);
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error(`缺少按钮：${label}`);
    }
    return button;
  }

  function query_button_by_text(text: string): HTMLButtonElement {
    const button = [...(container?.querySelectorAll("button") ?? [])].find((candidate) => {
      return candidate.textContent?.includes(text);
    });
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error(`缺少按钮文本：${text}`);
    }
    return button;
  }

  /** 两个提交入口共同遵守替换锁。 */
  function expect_replace_submit_disabled(disabled: boolean): void {
    expect(query_button_by_label("替换当前").disabled).toBe(disabled);
    expect(query_button_by_label("全部替换").disabled).toBe(disabled);
  }

  it.each(["filter", "replace"] as const)("%s 模式只向容器传递 DOM 属性", async (variant) => {
    await render_search_bar({ variant });
    const section = container!.querySelector('[role="search"]')!;
    expect(section.getAttribute("aria-label")).toBe("搜索工具栏");
    for (const name of ["variant", "keyword", "replace_text"]) {
      expect(section.hasAttribute(name)).toBe(false);
    }
  });

  it("本地写入语义下锁住搜索控件并保留替换文本编辑", async () => {
    await render_search_bar({
      search_disabled: true,
      replace_actions_disabled: true,
    });

    expect(query_input("搜索").disabled).toBe(true);
    expect(query_button_by_label("清空搜索").disabled).toBe(true);
    expect(query_button_by_text("范围").disabled).toBe(true);
    expect(query_button_by_text("正则").disabled).toBe(true);
    expect(query_input("替换为").disabled).toBe(false);
    expect(query_button_by_label("清空替换").disabled).toBe(false);
    expect_replace_submit_disabled(true);
  });

  it("替换动作锁定时保持搜索控件和替换文本可编辑", async () => {
    await render_search_bar({
      replace_actions_disabled: true,
    });

    expect(query_input("搜索").disabled).toBe(false);
    expect(query_button_by_label("清空搜索").disabled).toBe(false);
    expect(query_button_by_text("范围").disabled).toBe(false);
    expect(query_button_by_text("正则").disabled).toBe(false);
    expect(query_input("替换为").disabled).toBe(false);
    expect_replace_submit_disabled(true);
  });

  it.each([
    { name: "空白关键词", keyword: "   ", replace_text: "梨", invalid_message: null },
    { name: "正则错误", keyword: "(", replace_text: "梨", invalid_message: "正则无效" },
  ])("$name 时禁用替换提交", async (scenario) => {
    await render_search_bar({
      keyword: scenario.keyword,
      replace_text: scenario.replace_text,
      invalid_message: scenario.invalid_message,
    });

    expect_replace_submit_disabled(true);
  });

  it("替换文本为空时仍允许提交删除匹配内容", async () => {
    await render_search_bar({
      replace_text: "",
    });

    expect_replace_submit_disabled(false);

    await act(async () => {
      query_button_by_label("替换当前").click();
      query_button_by_label("全部替换").click();
    });

    expect(replace_next_calls).toBe(1);
    expect(replace_all_calls).toBe(1);
  });
});
