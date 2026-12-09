import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { AgentPreviewPage } from "./agent-preview";

vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: vi.fn(async () => ({ content: "正文" })),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light" }),
}));
vi.mock("./agent-markdown", () => ({
  AgentMarkdown: ({ text }: { text: string }) => (
    <h1 id={text === "新章节" ? text : "结论"}>{text}</h1>
  ),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(api_fetch).mockReset().mockResolvedValue({ content: "正文" });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it.each(["json", "jsonl"] as const)(
  "%s 解析失败提示不可用，重新打开恢复只读高亮视图",
  async (format) => {
    vi.mocked(api_fetch)
      .mockResolvedValueOnce({ content: format === "json" ? "{bad}" : '{"ok":1}\n{bad}' })
      .mockResolvedValueOnce({ content: '{"ok":1}' });

    const render = (activation: number) =>
      act(async () =>
        root.render(
          <AgentPreviewPage
            active
            document={{
              path: `work/data.${format}`,
              name: `data.${format}`,
              kind: "file",
              preview: format,
              anchor: null,
              activation,
              initial_scroll_top: 0,
            }}
          />,
        ),
      );

    await render(0);
    expect(container.querySelector("[role=status]")?.textContent).toBe(
      "app.feedback.content_unavailable",
    );
    expect(container.querySelector(".cm-content")).toBeNull();

    await render(1);
    const view = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
    expect(view.state.readOnly).toBe(true);
    expect(JSON.parse(view.state.doc.toString())).toEqual({ ok: 1 });
  },
);

it("文档切换保留滚动位置，锚点仅在新的打开意图且新正文就绪后定位", async () => {
  const scroll: Record<string, number> = {};
  const locate = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  const render = (active: string, activation: number, anchor = "结论") =>
    act(async () =>
      root.render(
        <>
          {["a", "b"].map((path) => (
            <AgentPreviewPage
              key={path}
              active={active === path}
              initial_scroll_top={scroll[path] ?? 0}
              on_scroll_change={(top) => (scroll[path] = top)}
              document={{
                path,
                name: path,
                kind: "file",
                preview: "markdown",
                anchor,
                activation,
                initial_scroll_top: scroll[path] ?? 0,
              }}
            />
          ))}
        </>,
      ),
    );

  await render("a", 1);
  const first = container.querySelector<HTMLElement>(".agent-document")!;
  first.scrollTop = 120;
  await act(async () => first.dispatchEvent(new Event("scroll", { bubbles: true })));
  await render("b", 1);
  locate.mockClear();
  await render("a", 1);
  expect(first.scrollTop).toBe(120);
  expect(locate).not.toHaveBeenCalled();

  const pending = Promise.withResolvers<{ content: string }>();
  vi.mocked(api_fetch).mockReturnValueOnce(pending.promise);
  await render("a", 2, "新章节");
  expect(locate).not.toHaveBeenCalled();
  await act(async () => pending.resolve({ content: "新章节" }));
  expect(locate.mock.contexts).toEqual([container.querySelector('h1[id="新章节"]')]);
});
