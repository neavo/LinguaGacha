import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadProofreadingContext } from "../proofreading-page-state-contract";
import type {
  ProofreadingContextItem,
  ProofreadingContextPage,
} from "@shared/proofreading/proofreading-types";
import { ProofreadingContextView } from "./proofreading-context-view";

const push_error_toast_mock = vi.hoisted(() => vi.fn());
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_error_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

/** 构造上下文行，行号与游标一致以便核对跳转。 */
function make_item(
  id: number,
  overrides: Partial<ProofreadingContextItem> = {},
): ProofreadingContextItem {
  return {
    row_id: String(id),
    row_number: id,
    src: `原文 ${id}`,
    dst: `译文 ${id}`,
    name_src: null,
    name_dst: null,
    ...overrides,
  };
}

/** 模拟用户滚动，触发边缘检查。 */
function scroll(list: HTMLOListElement, top: number): void {
  list.scrollTop = top;
  list.dispatchEvent(new Event("scroll"));
}

describe("ProofreadingContextView", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    push_error_toast_mock.mockReset();
  });

  /** 复用挂载点，保留弹窗内的滚动状态。 */
  function render_view(element: JSX.Element): HTMLDivElement {
    container ??= document.body.appendChild(document.createElement("div"));
    root ??= createRoot(container);
    act(() => root?.render(element));
    return container;
  }

  it("当前条目优先展示草稿并保留可复制空白，邻近条目可点击跳转并在忙碌时禁用", () => {
    const on_open_item = vi.fn(async () => {});
    const on_load_more = vi.fn<ReadProofreadingContext>();
    const initial_page: ProofreadingContextPage = {
      rows: [
        make_item(19, { src: "前文", dst: "前译", name_src: "甲", name_dst: "A" }),
        make_item(20, {
          src: "目标 原文　含\t缩进",
          dst: "旧译文",
          name_src: "乙",
          name_dst: "旧姓名",
        }),
        make_item(21, { src: "后文", dst: "后译" }),
      ],
      has_before: false,
      has_after: false,
    };
    const render = (disabled: boolean) =>
      render_view(
        <ProofreadingContextView
          disabled={disabled}
          on_load_more={on_load_more}
          on_open_item={on_open_item}
          initial_page={initial_page}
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

  it("双向同时续载只补偿顶部位移，失败保留已读并滚离后重试", async () => {
    const on_load_more = vi.fn<ReadProofreadingContext>();
    const initial_page: ProofreadingContextPage = {
      rows: Array.from({ length: 10 }, (_, index) => make_item(index + 10)),
      has_before: true,
      has_after: true,
    };

    const rendered = render_view(
      <ProofreadingContextView
        disabled={false}
        on_load_more={on_load_more}
        on_open_item={async () => {}}
        initial_page={initial_page}
        target_row_id="15"
        draft_item={{ dst: "译文 15", name_dst: "" }}
      />,
    );
    const list = rendered.querySelector<HTMLOListElement>("ol")!;
    // jsdom 不排版，用原首行的位置区分顶部插入和底部追加。
    const first = list.firstElementChild!;
    Object.defineProperty(list, "clientHeight", { value: 600 });
    Object.defineProperty(list, "scrollHeight", { get: () => list.childElementCount * 100 });
    Object.defineProperty(first, "offsetTop", {
      get: () => Array.from(list.children).indexOf(first) * 100,
    });

    on_load_more
      .mockResolvedValueOnce({
        rows: [make_item(8), make_item(9)],
        has_before: true,
        has_after: true,
      })
      .mockResolvedValueOnce({
        rows: [make_item(20), make_item(21)],
        has_before: true,
        has_after: false,
      });
    await act(async () => {
      scroll(list, 0);
      scroll(list, 400);
      scroll(list, 180);
    });
    expect(on_load_more).toHaveBeenCalledTimes(2);
    expect(on_load_more).toHaveBeenCalledWith({ row_id: "10", direction: "before" });
    expect(on_load_more).toHaveBeenCalledWith({ row_id: "19", direction: "after" });
    expect(list.lastElementChild?.textContent).toContain("#21");
    expect(list.scrollTop).toBe(380); // 请求期间滚到 180，只有前两行贡献位移。

    // 续载失败保留已读内容且只报一次错；停留在顶部边缘不重复触发，滚离再滚回恢复重试。
    on_load_more.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      scroll(list, 80);
    });
    expect(push_error_toast_mock).toHaveBeenCalledTimes(1);
    expect(list.querySelectorAll("li")).toHaveLength(14);

    await act(async () => {
      scroll(list, 40);
    });
    expect(on_load_more).toHaveBeenCalledTimes(3);

    on_load_more.mockResolvedValueOnce({
      rows: [make_item(7)],
      has_before: false,
      has_after: true,
    });
    await act(async () => {
      scroll(list, 800);
      scroll(list, 0);
    });
    expect(on_load_more).toHaveBeenLastCalledWith({ row_id: "8", direction: "before" });
    expect(list.querySelector("li")?.textContent).toContain("#7");
  });
});
