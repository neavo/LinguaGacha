import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { undoDepth } from "@codemirror/commands";
import { AppEditor, type AppEditorHandle } from "@frontend/widgets/app-editor/app-editor";

vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params === undefined ? key : `${key}:${Object.values(params).join(",")}`,
  }),
}));
vi.mock("@frontend/widgets/tooltip", () => ({
  Tooltip: (p: { children: ReactNode }) => <>{p.children}</>,
  TooltipTrigger: (p: { render: ReactNode }) => <>{p.render}</>,
  TooltipContent: (p: { children: ReactNode }) => <>{p.children}</>,
}));

const get_content = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(".cm-content")!;

function dispatch_tab(content: HTMLElement): boolean {
  content.focus();
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    code: "Tab",
    bubbles: true,
    cancelable: true,
  });
  content.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("AppEditor", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  async function render(el: ReactNode): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () => root?.render(el));
    return container;
  }

  it("支持错误提示与操作、动态 placeholder、Tab 缩进重配及最新 on_blur 回调", async () => {
    const first_blur = vi.fn();
    const latest_blur = vi.fn();
    const host = await render(
      <AppEditor
        value=""
        aria_label="正文"
        placeholder="输入 JSON"
        read_only={false}
        indent_with_tab={false}
        error_message="无效规则"
        aria_invalid
        error_action={<button>恢复</button>}
        on_blur={first_blur}
      />,
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("无效规则恢复");
    expect(host.querySelector(".app-editor")?.getAttribute("data-invalid")).toBe("true");
    expect(host.querySelector(".cm-placeholder")?.textContent).toBe("输入 JSON");
    expect(dispatch_tab(get_content(host))).toBe(false);

    await render(
      <AppEditor
        value=""
        aria_label="正文"
        placeholder="JSON eingeben"
        read_only={false}
        indent_with_tab
        error_message={null}
        aria_invalid
        on_blur={latest_blur}
      />,
    );
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(get_content(host).getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector(".cm-placeholder")?.textContent).toBe("JSON eingeben");
    expect(dispatch_tab(get_content(host))).toBe(true);

    await act(async () => {
      const content = get_content(host);
      content.focus();
      content.blur();
    });
    expect(first_blur).not.toHaveBeenCalled();
    expect(latest_blur).toHaveBeenCalledTimes(1);
  });

  it("扩展限制输入但外部替换绕过且不入历史；CRLF 裁剪选区且等价换行不替换；字段形态归一单行", async () => {
    const extensions = EditorState.changeFilter.of(() => false);
    const on_change = vi.fn();
    const host = await render(
      <AppEditor
        value="old"
        aria_label="编辑文档"
        read_only={false}
        extensions={extensions}
        on_change={on_change}
      />,
    );
    const view = EditorView.findFromDOM(get_content(host))!;
    await act(async () => view.dispatch({ changes: { from: 0, insert: "blocked" } }));
    expect(view.state.doc.toString()).toBe("old");

    await render(
      <AppEditor
        value={"x".repeat(10)}
        aria_label="编辑文档"
        read_only={false}
        extensions={extensions}
        on_change={on_change}
      />,
    );
    expect(undoDepth(view.state)).toBe(0);
    expect(on_change).not.toHaveBeenCalled();

    await act(async () => view.dispatch({ selection: { anchor: 10 } }));
    await render(
      <AppEditor
        value={"a\r\nb\r\nc"}
        aria_label="编辑文档"
        read_only={false}
        extensions={extensions}
      />,
    );
    expect(view.state.selection.main.head).toBe(5);
    const doc = view.state.doc;
    await render(
      <AppEditor
        value={"a\nb\nc"}
        aria_label="编辑文档"
        read_only={false}
        extensions={extensions}
      />,
    );
    expect(view.state.doc).toBe(doc);

    await render(
      <AppEditor variant="field" value={"Alice\r\nBob"} aria_label="原文姓名" read_only />,
    );
    expect(get_content(host).textContent).toBe("Alice Bob");
    expect(host.querySelector(".app-editor__wrap-action")).toBeNull();
  });

  it("只读切换同步 DOM 编辑语义并保留内容，换行开关在内容与只读更新后保持设置", async () => {
    const editor_ref = createRef<AppEditorHandle>();
    const host = await render(
      <AppEditor ref={editor_ref} value="Alpha" aria_label="切换" read_only={false} />,
    );
    const content = get_content(host);
    await act(async () => editor_ref.current?.focus());
    expect(document.activeElement).toBe(content);
    expect(content.getAttribute("contenteditable")).toBe("true");
    expect(host.querySelector(".app-editor--wrap-lines")).not.toBeNull();

    const wrap = host.querySelector<HTMLButtonElement>(
      'button[aria-label="app.editor.line_wrap"]',
    )!;
    await act(async () => wrap.click());
    expect(host.querySelector(".app-editor--wrap-lines")).toBeNull();

    await render(<AppEditor ref={editor_ref} value="Gamma" aria_label="切换" read_only />);
    expect(content.getAttribute("contenteditable")).toBe("false");
    expect(content.textContent).toBe("Gamma");
    expect(host.querySelector(".app-editor--wrap-lines")).toBeNull();

    await render(<AppEditor ref={editor_ref} value="Gamma" aria_label="切换" read_only={false} />);
    expect(content.getAttribute("contenteditable")).toBe("true");
  });

  it("查看器支持换行控制、语义高亮范围替换与选区长度裁剪", async () => {
    const host = await render(
      <AppEditor
        variant="viewer"
        value={"name\n第一行\n第二行"}
        aria_label="结果"
        ranges={[
          { start: 0, end: 4, kind: "property" },
          { start: 5, end: 12, kind: "text" },
        ]}
      />,
    );
    const content = get_content(host);
    const view = EditorView.findFromDOM(content)!;
    expect(content.getAttribute("contenteditable")).toBe("false");
    expect(content.getAttribute("tabindex")).toBe("0");
    await act(async () => view.dispatch({ selection: { anchor: 5, head: 12 } }));
    expect(content.querySelector(".cm-viewer-property")?.textContent).toBe("name");

    const wrap = host.querySelector<HTMLButtonElement>(
      'button[aria-label="app.editor.line_wrap"]',
    )!;
    await act(async () => wrap.click());
    expect(wrap.getAttribute("aria-pressed")).toBe("false");

    await render(
      <AppEditor
        variant="viewer"
        value="null"
        aria_label="结果"
        ranges={[{ start: 0, end: 4, kind: "keyword" }]}
      />,
    );
    expect(get_content(host)).toBe(content);
    expect(content.querySelector(".cm-viewer-property")).toBeNull();
    expect(content.querySelector(".cm-viewer-keyword")?.textContent).toBe("null");
    expect(view.state.selection.main.head).toBe(4);
  });

  it("后台查看器首次显示才恢复滚动位置，滚动回调仅在激活时发布", async () => {
    const on_scroll = vi.fn();
    const show = (active: boolean) =>
      render(
        <AppEditor
          variant="viewer"
          value="one\ntwo"
          aria_label="预览"
          active={active}
          initial_scroll_top={80}
          on_scroll={on_scroll}
        />,
      );
    const host = await show(false);
    const view = EditorView.findFromDOM(get_content(host))!;
    expect(view.scrollDOM.scrollTop).toBe(0);
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(on_scroll).not.toHaveBeenCalled();

    await show(true);
    expect(view.scrollDOM.scrollTop).toBe(80);
    view.scrollDOM.scrollTop = 120;
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(on_scroll).toHaveBeenLastCalledWith(120);

    await show(false);
    await show(true);
    expect(view.scrollDOM.scrollTop).toBe(120);
  });
});
