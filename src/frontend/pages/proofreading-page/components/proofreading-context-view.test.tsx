import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProofreadingContextView } from "./proofreading-context-view";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("ProofreadingContextView", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  function render_view(element: JSX.Element): HTMLDivElement {
    container ??= document.body.appendChild(document.createElement("div"));
    root ??= createRoot(container);
    act(() => root?.render(element));
    return container;
  }

  it("当前条目优先展示草稿并保留可复制空白，邻近条目可点击跳转并在忙碌时禁用", () => {
    const on_open_item = vi.fn(async () => {});
    const items = [
      { row_id: "19", row_number: 19, src: "前文", dst: "前译", name_src: "甲", name_dst: "A" },
      {
        row_id: "20",
        row_number: 20,
        src: "目标 原文　含\t缩进",
        dst: "旧译文",
        name_src: "乙",
        name_dst: "旧姓名",
      },
      { row_id: "21", row_number: 21, src: "后文", dst: "后译", name_src: null, name_dst: null },
    ];
    const render = (disabled: boolean) =>
      render_view(
        <ProofreadingContextView
          disabled={disabled}
          on_open_item={on_open_item}
          items={items}
          target_row_id="20"
          draft_item={{ dst: "草稿译文", name_dst: "新姓名" }}
        />,
      );

    const rendered = render(false);
    const current = rendered.querySelector("li[aria-current='true']")!;
    expect(current.textContent).toContain("目标 原文　含\t缩进");
    expect(current.textContent).toContain("草稿译文");
    expect(current.textContent).toContain("新姓名");
    expect(current.textContent).not.toContain("旧译文");
    expect(
      current.querySelector(".proofreading-page__context-whitespace--space")?.textContent,
    ).toBe(" ");
    expect(
      current.querySelector(".proofreading-page__context-whitespace--fullwidth-space")?.textContent,
    ).toBe("　");
    expect(current.querySelector(".proofreading-page__context-whitespace--tab")?.textContent).toBe(
      "\t",
    );

    act(() => rendered.querySelectorAll<HTMLButtonElement>("button")[0]!.click());
    expect(on_open_item).toHaveBeenCalledWith("19");

    render(true);
    expect(
      [...rendered.querySelectorAll<HTMLButtonElement>("button")].every((b) => b.disabled),
    ).toBe(true);
  });
});
