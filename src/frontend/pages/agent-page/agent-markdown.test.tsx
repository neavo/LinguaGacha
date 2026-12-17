import { Blob } from "node:buffer"; // 与 Vitest 的 `URL.createObjectURL` 共用 Node 实现，避免读取 jsdom 私有字段。
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  open_file: vi.fn(),
  open_external_url: vi.fn(),
  api_fetch: vi.fn(),
  api_blob: vi.fn(),
  push_toast: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  open_external_url: mocks.open_external_url,
  api_fetch: mocks.api_fetch,
  api_blob: mocks.api_blob,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.push_toast,
  push_toast: mocks.push_toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: mocks.t }),
}));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light", font_size_preference: "normal" }),
}));

import { AgentFileContext } from "./agent-file-context";
import { AgentMarkdown } from "./agent-markdown";

describe("AgentMarkdown", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mocks.open_external_url.mockReset().mockResolvedValue(undefined);
    mocks.api_fetch.mockReset().mockImplementation(async (_r, b) => ({
      path: b.path,
      name: "报告",
      kind: "file",
      preview: "markdown",
    }));
    mocks.open_file.mockClear();
    mocks.api_blob.mockReset();
    mocks.push_toast.mockReset();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  async function render_md(
    text: string,
    streaming = false,
    document_path?: string,
  ): Promise<HTMLDivElement> {
    if (!container) {
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    }
    await act(async () =>
      root?.render(
        <AgentFileContext value={{ chat_id: "session", active: true, open_file: mocks.open_file }}>
          <AgentMarkdown
            text={text}
            streaming={streaming}
            {...(document_path ? { document_path } : {})}
          />
        </AgentFileContext>,
      ),
    );
    return container;
  }

  it("重复标题生成唯一中文锚点，链接按安全策略过滤、显式邮寄与外链分流、页内锚点保留原生跳转", async () => {
    const view = await render_md(
      [
        "# **检查** `Report`",
        "# 检查 Report",
        "邮箱 a@example.com 或 [联系](mailto:c@example.com)",
        "[证据](https://example.com) [脚本](javascript:alert) [盘符](E:/report.md) [跳转](#section)",
        '<span id="section" style="color: red">重点</span>',
      ].join("\n\n"),
      false,
      "work/report.md",
    );
    expect([...view.querySelectorAll("h1")].map((h) => h.id)).toEqual([
      "检查-report",
      "检查-report-1",
    ]);
    expect([...view.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "mailto:c@example.com",
      "https://example.com",
      "#section",
    ]);
    await act(async () =>
      view.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!.click(),
    );
    expect(mocks.open_external_url).toHaveBeenCalledWith("https://example.com");

    const target = view.querySelector<HTMLSpanElement>("#section")!;
    const scroll_into_view = vi.fn();
    target.scrollIntoView = scroll_into_view;
    const anchor_click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => view.querySelector('a[href="#section"]')!.dispatchEvent(anchor_click));
    expect(anchor_click.defaultPrevented).toBe(true);
    expect(scroll_into_view).toHaveBeenCalledWith({ block: "start" });
    expect(target.style.color).toBe("red");
  });

  it("本地图片按文档路径打开，读取失败静默降级，位图按像素密度限宽", async () => {
    vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(2);
    mocks.api_blob.mockResolvedValue(new Blob(["img"], { type: "image/png" }));

    const view = await render_md(
      "[相关](../related.md#sec)\n\n![配图](./chart.png)\n\n![坏图](file://[invalid/a.png)",
      false,
      "file:///E:/Output/report.md",
    );
    await act(async () => view.querySelector("a")!.click());
    expect(mocks.open_file).toHaveBeenLastCalledWith(
      "file:///E:/related.md#sec",
      expect.anything(),
    );

    const img = view.querySelector("img")!;
    Object.defineProperty(img, "naturalWidth", { value: 320 });
    await act(async () => img.dispatchEvent(new Event("load")));
    expect(img.style.width).toBe("160px");
    await act(async () => img.closest("button")!.click());
    expect(mocks.open_file).toHaveBeenLastCalledWith(
      "file:///E:/Output/chart.png",
      expect.anything(),
    );
    mocks.api_blob.mockRejectedValueOnce(new Error("file.not_found"));
    await render_md("![缺图](work/missing.png)");
    expect(view.querySelector("img")!.hasAttribute("src")).toBe(false);
    await act(async () => view.querySelector("button")!.click());
    expect(mocks.open_file).toHaveBeenLastCalledWith("work/missing.png", expect.anything());
    expect(mocks.push_toast).not.toHaveBeenCalled();

    // 矢量图不受位图像素上限影响。
    mocks.api_blob.mockResolvedValue(new Blob(["svg"], { type: "image/svg+xml" }));
    await render_md("![图标](work/icon.svg)");
    const svg_img = view.querySelector("img")!;
    Object.defineProperty(svg_img, "naturalWidth", { value: 320 });
    await act(async () => svg_img.dispatchEvent(new Event("load")));
    expect(svg_img.style.width).toBe("");
  });

  it("流式未完成链接/语法平滑过渡到完整表格、公式、提示块及 Shiki 代码高亮与复制", async () => {
    const write_text = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const view = await render_md("[报告\n\n<mark>进行中</mark>\n\n**加粗", true);
    expect(view.querySelector("a")).toBeNull();
    expect(view.querySelector("strong")?.textContent).toBe("加粗");

    const source = 'const heroine = "Lingua";';
    await render_md(
      [
        "[报告](work/report.md)",
        "| 名称 |\n| --- |\n| 内容 |",
        "行内 $E = mc^2$。\n\n$$\n\\frac{1}{2}\n$$",
        "> [!IMPORTANT]\n> 保留 **重点**。",
        "```js\n" + source + "\n```",
        "```linguagacha-unknown\nconst unknown = true;\n```",
      ].join("\n\n"),
      false,
    );
    await act(() => vi.dynamicImportSettled());
    await vi.waitFor(() => {
      const colors = new Set(
        [...view.querySelectorAll<HTMLElement>("pre code span")]
          .map((s) => s.style.getPropertyValue("--sdm-c"))
          .filter((c) => c && c !== "inherit"),
      );
      expect(colors.size).toBeGreaterThan(1);
    });
    expect(view.querySelector("table")?.textContent).toContain("内容");
    expect(view.querySelectorAll(".katex")).toHaveLength(2);
    expect(view.querySelector(".markdown-alert-important strong")?.textContent).toBe("重点");
    expect(view.textContent).toContain("const unknown = true;");

    await act(async () =>
      view.querySelector<HTMLButtonElement>('[title="agent_page.markdown.copy_code"]')?.click(),
    );
    expect(write_text).toHaveBeenCalledWith(`${source}\n`);
  });

  it("Mermaid 图表获焦后接管滚轮缩放，Escape 和失焦后交还页面滚动", async () => {
    const view = await render_md('<div data-streamdown="mermaid"><span>图表</span></div>\n\n正文');
    const diagram = view.querySelector<HTMLElement>('[data-streamdown="mermaid"]')!;
    const zoom = vi.fn((e: Event) => e.preventDefault());
    diagram.addEventListener("wheel", zoom);

    diagram
      .querySelector("span")!
      .dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }));
    expect(zoom).not.toHaveBeenCalled();

    diagram
      .querySelector("span")!
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    expect(document.activeElement).toBe(diagram);
    diagram.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }),
    );
    expect(zoom).toHaveBeenCalledOnce();

    diagram.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    diagram.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }),
    );
    expect(zoom).toHaveBeenCalledOnce();
  });
});
