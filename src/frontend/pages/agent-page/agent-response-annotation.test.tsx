import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@frontend/widgets/tooltip";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import {
  AgentReferenceAnnotationPopover,
  AgentResponseAnnotationEditor,
  AgentResponseAnnotationViewer,
} from "./agent-response-annotation";

describe("AgentResponseAnnotation", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  /** 挂载共用批注面板及其提示上下文。 */
  async function render_view(view: ReactNode): Promise<HTMLDivElement> {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<TooltipProvider>{view}</TooltipProvider>));
    return container;
  }

  it("编辑器把评论变化和键盘操作交还给拥有者", async () => {
    const on_comment_change = vi.fn();
    const on_submit = vi.fn();
    const on_cancel = vi.fn();
    const view = await render_view(
      <AgentResponseAnnotationEditor
        aria-label="添加批注"
        selected_text="旧回复"
        comment="原评论"
        on_comment_change={on_comment_change}
        on_submit={on_submit}
        on_cancel={on_cancel}
      />,
    );
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea");
    if (textarea === null) throw new Error("缺少批注输入");

    await act(async () => set_textarea_value(textarea, "新评论"));
    const submit_event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    const newline_event = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const composing_event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing_event, "isComposing", { value: true });
    await act(async () => textarea.dispatchEvent(submit_event));
    await act(async () => textarea.dispatchEvent(newline_event));
    await act(async () => textarea.dispatchEvent(composing_event));
    await act(async () =>
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(on_comment_change).toHaveBeenCalledWith("新评论");
    expect(on_submit).toHaveBeenCalledOnce();
    expect(on_cancel).toHaveBeenCalledOnce();
    expect(submit_event.defaultPrevented).toBe(true);
    expect(newline_event.defaultPrevented).toBe(false);
    expect(composing_event.defaultPrevented).toBe(false);
  });

  it("只读视图可关闭，空评论不生成占位", async () => {
    const on_cancel = vi.fn();
    const view = await render_view(
      <AgentResponseAnnotationViewer
        aria-label="批注"
        selected_text="旧回复"
        comment="请更准确"
        on_cancel={on_cancel}
      />,
    );
    expect(view.querySelector("blockquote")?.textContent).toBe("旧回复");
    expect(view.querySelector("p")?.textContent).toBe("请更准确");
    const close = view.querySelector<HTMLButtonElement>("button")!;
    await act(async () => close.click());
    expect(on_cancel).toHaveBeenCalledOnce();

    await act(async () =>
      root?.render(
        <TooltipProvider>
          <AgentResponseAnnotationViewer
            aria-label="批注"
            selected_text="旧回复"
            comment=""
            on_cancel={vi.fn()}
          />
        </TooltipProvider>,
      ),
    );
    expect(view.querySelector("p")).toBeNull();
  });

  it("连续切换不同批注时重置编辑草稿，避免旧评论串台", async () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const on_save = vi.fn();
    try {
      await render_view(
        <AgentReferenceAnnotationPopover
          anchor={anchor}
          annotation={{ selectedText: "选文 A", comment: "旧评论 A" }}
          on_close={vi.fn()}
          on_save={on_save}
        />,
      );
      const first_input = document.querySelector<HTMLTextAreaElement>(
        ".agent-annotation-editor__comment",
      )!;
      await act(async () => set_textarea_value(first_input, "未保存草稿"));

      await act(async () =>
        root?.render(
          <TooltipProvider>
            <AgentReferenceAnnotationPopover
              anchor={anchor}
              annotation={{ selectedText: "选文 B", comment: "原评论 B" }}
              on_close={vi.fn()}
              on_save={on_save}
            />
          </TooltipProvider>,
        ),
      );
      const second_input = document.querySelector<HTMLTextAreaElement>(
        ".agent-annotation-editor__comment",
      )!;
      expect(second_input.value).toBe("原评论 B");
      await act(async () =>
        second_input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        ),
      );
      expect(on_save).toHaveBeenCalledExactlyOnceWith("原评论 B");
    } finally {
      anchor.remove();
    }
  });
});

/** 通过原生 setter 与 input 事件驱动 React 受控输入。 */
function set_textarea_value(textarea: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}
