import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import {
  AgentReferenceAnnotationPopover,
  AgentResponseAnnotationEditor,
  AgentResponseAnnotationViewer,
} from "./agent-response-annotation";

function set_val(textarea: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AgentResponseAnnotation", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render(view: ReactNode): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(<TooltipProvider>{view}</TooltipProvider>));
    return container;
  }

  it("编辑器转发评论变化、Enter 提交（忽略 Shift/IME）与 Escape 取消，只读视图省略空评论", async () => {
    const on_comment_change = vi.fn();
    const on_submit = vi.fn();
    const on_cancel = vi.fn();
    const view = await render(
      <AgentResponseAnnotationEditor
        aria-label="添加批注"
        selected_text="旧回复"
        comment="原评论"
        on_comment_change={on_comment_change}
        on_submit={on_submit}
        on_cancel={on_cancel}
      />,
    );
    const ta = view.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => set_val(ta, "新评论"));

    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    const shift = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const ime = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(ime, "isComposing", { value: true });

    await act(async () => {
      ta.dispatchEvent(enter);
      ta.dispatchEvent(shift);
      ta.dispatchEvent(ime);
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(on_comment_change).toHaveBeenCalledWith("新评论");
    expect(on_submit).toHaveBeenCalledOnce();
    expect(on_cancel).toHaveBeenCalledOnce();
    expect([enter.defaultPrevented, shift.defaultPrevented, ime.defaultPrevented]).toEqual([
      true,
      false,
      false,
    ]);

    await render(
      <AgentResponseAnnotationViewer
        aria-label="批注"
        selected_text="旧回复"
        comment=""
        on_cancel={on_cancel}
      />,
    );
    expect(view.querySelector("blockquote")?.textContent).toBe("旧回复");
    expect(view.querySelector("p")).toBeNull();
  });

  it("浮层切换不同批注时重置编辑草稿，防止旧评论串台", async () => {
    const anchor = document.body.appendChild(document.createElement("button"));
    const on_save = vi.fn();
    try {
      await render(
        <AgentReferenceAnnotationPopover
          anchor={anchor}
          annotation={{ selectedText: "选文 A", comment: "旧评论 A" }}
          on_close={vi.fn()}
          on_save={on_save}
        />,
      );
      await act(async () =>
        set_val(
          document.querySelector<HTMLTextAreaElement>(".agent-annotation-editor__comment")!,
          "未保存草稿",
        ),
      );

      await render(
        <AgentReferenceAnnotationPopover
          anchor={anchor}
          annotation={{ selectedText: "选文 B", comment: "原评论 B" }}
          on_close={vi.fn()}
          on_save={on_save}
        />,
      );
      const second = document.querySelector<HTMLTextAreaElement>(
        ".agent-annotation-editor__comment",
      )!;
      expect(second.value).toBe("原评论 B");
      await act(async () =>
        second.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        ),
      );
      expect(on_save).toHaveBeenCalledExactlyOnceWith("原评论 B");
    } finally {
      anchor.remove();
    }
  });
});
