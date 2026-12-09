import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { AgentResponseAnnotationSelection } from "./agent-response-annotation-selection";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("AgentResponseAnnotationSelection", () => {
  let root: Root;
  let container: HTMLDivElement;
  const on_add = vi.fn();

  beforeEach(() => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    window.getSelection()?.removeAllRanges();
    container.remove();
    on_add.mockReset();
  });

  async function render(
    children: ReactNode = (
      <article data-agent-annotation-message="true" tabIndex={-1}>
        <div>
          <p>第一段正文</p>
          <p>第二段正文</p>
        </div>
      </article>
    ),
    disabled = false,
  ): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AgentResponseAnnotationSelection disabled={disabled} on_add={on_add}>
            {children}
          </AgentResponseAnnotationSelection>
        </TooltipProvider>,
      ),
    );
  }

  function select(start: Node, end: Node = start, end_offset = 3): void {
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end_offset);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
  }

  const toolbar = () => document.querySelector('[role="toolbar"]');
  const btn = () => document.querySelector<HTMLButtonElement>('[role="toolbar"] button')!;
  const text = () => container.querySelector("p")!.firstChild!;
  const pointer = (target: EventTarget, type: string, button = 0) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, button }));
  const flush = () => act(async () => new Promise<void>((r) => requestAnimationFrame(() => r())));

  it("容器外松手出条、不抢焦点、Tab 进编辑冻结流式正文并提交，右键保留选区", async () => {
    await render();
    const message = container.querySelector<HTMLElement>("article")!;
    message.focus();

    await act(async () => pointer(container.querySelector("p")!, "pointerdown"));
    select(text(), text(), 5);
    await flush();
    expect(toolbar()).toBeNull();
    await act(async () => pointer(document.body, "pointerup"));
    await flush();
    expect(toolbar()).not.toBeNull();
    expect(document.activeElement).toBe(message);

    // 右键按下保留原生选区
    await act(async () => pointer(container.querySelector("p")!, "pointerdown", 2));
    expect(window.getSelection()?.toString()).toBe("第一段正文");

    // Tab 聚焦按钮，点击打开编辑器后流式改写 DOM 不影响冻结引用
    await act(async () =>
      message.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      ),
    );
    expect(document.activeElement).toBe(btn());
    await act(async () => btn().click());
    const textarea = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "  请改写  ",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      container.querySelector("p")!.textContent = "持续生成的新正文";
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await flush();
    expect(document.querySelector("blockquote")?.textContent).toBe("第一段正文");

    await act(async () =>
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(on_add).toHaveBeenCalledWith({ selectedText: "第一段正文", comment: "请改写" });
    expect(document.activeElement).toBe(message);
  });

  it.each(["回复", "思考", "图表", "按钮"] as const)("跨%s边界的选区被拒绝", async (kind) => {
    const middle =
      kind === "思考" ? (
        <div data-agent-annotation-exclude="true">思考</div>
      ) : kind === "图表" ? (
        <div data-streamdown="mermaid">图表</div>
      ) : kind === "按钮" ? (
        <button>操作</button>
      ) : null;
    await render(
      <>
        <article data-agent-annotation-message="true">
          <div>
            <p>第一段</p>
            {middle}
            {kind !== "回复" && <p>第二段</p>}
          </div>
        </article>
        {kind === "回复" && (
          <article data-agent-annotation-message="true">
            <div>
              <p>第二段</p>
            </div>
          </article>
        )}
      </>,
    );
    const ps = container.querySelectorAll("p");
    select(ps[0]!.firstChild!, ps[1]!.firstChild!);
    await flush();
    expect(toolbar()).toBeNull();
  });

  it("流式失效、Escape/外部点击/失焦与禁用态均立即收起动作条，恢复后可重选", async () => {
    await render();
    for (const dismiss of ["escape", "outside", "blur", "mutate"] as const) {
      select(text());
      await flush();
      expect(toolbar()).not.toBeNull();
      document.dispatchEvent(new Event("selectionchange"));
      await act(async () => {
        if (dismiss === "escape")
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        else if (dismiss === "outside") pointer(document.body, "pointerdown");
        else if (dismiss === "blur") window.dispatchEvent(new Event("blur"));
        else {
          btn().focus();
          container.querySelector("p")!.textContent = "替换正文";
        }
      });
      await flush();
      expect(toolbar()).toBeNull();
    }

    await render(undefined, true);
    select(text());
    await flush();
    expect(toolbar()).toBeNull();

    await render();
    select(text());
    await flush();
    expect(toolbar()).not.toBeNull();
  });
});
