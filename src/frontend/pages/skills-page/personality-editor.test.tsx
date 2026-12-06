import { DOCUMENT_AUTOSAVE_DELAY_MS } from "@frontend/features/document-editor/use-autosave-document";
import { read_skill_editor_document, skill_editor_layout } from "./skill-editor-document";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AppearanceContext } from "@frontend/app/appearance/appearance-context";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { PersonalityEditor } from "./personality-editor";
import { create_text_resolver } from "@shared/i18n";

const t = create_text_resolver("zh-CN");
const mocks = vi.hoisted(() => ({ api: vi.fn(), owner: null as "agent" | null }));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({
    projects: { project: { agent: mocks.owner === "agent" } },
  }),
}));

describe("角色设定编辑", () => {
  let root: Root;
  let container: HTMLDivElement;
  let disk: { body: string; revision: string };
  let hold: (() => Promise<void>) | undefined;
  const back = vi.fn();
  beforeEach(async () => {
    mocks.owner = null;
    mocks.api.mockReset();
    back.mockReset();
    hold = undefined;
    disk = { body: "Custom role", revision: "1" };
    mocks.api.mockImplementation(
      async (url: string, request: { body?: string | null; revision?: string }) => {
        if (url.endsWith("/save")) {
          if (request.body !== null) await hold?.();
          disk = {
            body: request.body === null ? "Default role" : request.body!,
            revision: String(Number(disk.revision) + 1),
          };
        }
        return { ...disk };
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await render();
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });
  /** 从工具栏读取当前保存反馈。 */
  function status() {
    return container.querySelector(".document-editor__status-label")?.textContent;
  }
  /** 通过真实编辑工作面验证保存与重置。 */
  async function render() {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext
            value={{
              resolved_theme: "light",
              theme_preference: "light",
              font_preference: "system",
              font_size_preference: "normal",
              set_font_size_preference: () => {},
              set_theme_preference: () => {},
              set_font_preference: () => {},
            }}
          >
            <TooltipProvider>
              <PageLeaveProvider>
                <PersonalityEditor on_back={back} />
              </PageLeaveProvider>
            </TooltipProvider>
          </AppearanceContext>
        </LocaleProvider>,
      ),
    );
  }
  /** 取得当前 CodeMirror 实例，重置后不复用旧实例。 */
  function view() {
    return EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  }
  /** 只编辑正文，保留受保护的元数据。 */
  async function edit(body: string) {
    await act(async () =>
      view().dispatch({
        changes: {
          from: skill_editor_layout(view().state.doc).body_from,
          to: view().state.doc.length,
          insert: body,
        },
        userEvent: "input",
      }),
    );
  }
  /** 从顶栏打开确认窗。 */
  async function open_reset() {
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".document-editor__toolbar button")]
        .find((button) => button.getAttribute("aria-label") === "重置")!
        .click(),
    );
  }
  /** 定位确认主操作，倒计时期间其可见文本只有剩余秒数。 */
  function confirmation() {
    return document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-primary-action"]',
    )!;
  }
  /** 按按钮展示的剩余秒数推进统一确认延迟。 */
  async function finish_confirm_delay() {
    await act(async () =>
      vi.advanceTimersByTimeAsync(Number.parseInt(confirmation().textContent!) * 1_000),
    );
  }
  it("角色仅首尾空白变化时，自动保存、显式保存与返回均不提交正文", async () => {
    await edit(" \nCustom role\t ");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    await act(async () =>
      container
        .querySelector(".document-editor")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true })),
    );
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.getAttribute("aria-label") === t("knowledge_page.editor.back"),
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(back).toHaveBeenCalledOnce();
    expect(mocks.api.mock.calls.filter(([url]) => String(url).endsWith("/save"))).toEqual([]);
  });

  it("人格呈现固定技能文档，元数据可选择复制但不能修改", async () => {
    const document = read_skill_editor_document(view().state.doc.toString());
    const fields = skill_editor_layout(view().state.doc).fields;
    for (const field of fields) {
      await act(async () => view().dispatch({ selection: { anchor: field.from, head: field.to } }));
      expect(
        view().state.sliceDoc(view().state.selection.main.from, view().state.selection.main.to),
      ).not.toBe("");
      await act(async () =>
        view().dispatch({
          changes: { from: field.from, to: field.to, insert: "changed" },
          userEvent: "input",
        }),
      );
    }
    expect(read_skill_editor_document(view().state.doc.toString())).toEqual(document);
    await edit("  Changed body\n");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(disk.body).toBe("  Changed body\n");
  });
  it("空正文可自动保存，运行占用期间暂停写入并在空闲后恢复", async () => {
    await edit("");
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    mocks.owner = "agent";
    await render();
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(disk.body).toBe("Custom role");
    expect(view().contentDOM.getAttribute("contenteditable")).toBe("false");
    mocks.owner = null;
    await render();
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(disk.body).toBe("");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });
  it("在途保存期间撤销到原文仍显示已修改，全部写入完成后显示已保存", async () => {
    let release!: () => void;
    hold = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    await edit("Saving role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    await act(async () => {
      expect(undo(view())).toBe(true);
    });
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Custom role");
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    hold = undefined;
    await act(async () => release());
    expect(disk.body).toBe("Custom role");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });
  it("重置等待在途保存后恢复默认并清除撤销历史", async () => {
    let release!: () => void;
    hold = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    await edit("Saving role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    await edit("Discarded draft");
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    await open_reset();
    await finish_confirm_delay();
    await act(async () => confirmation().click());
    expect(mocks.api.mock.calls.some(([, body]) => body.body === null)).toBe(false);
    await act(async () => release());
    expect(disk.body).toBe("Default role");
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Default role");
    expect(undo(view())).toBe(false);
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/save"))).toHaveLength(2);
    expect(back).not.toHaveBeenCalled();
  });
  it("确认窗口打开后出现运行占用，确认按钮仍受互斥约束", async () => {
    await open_reset();
    await finish_confirm_delay();
    expect(confirmation().disabled).toBe(false);
    mocks.owner = "agent";
    await render();
    expect(confirmation().disabled).toBe(true);
    expect(mocks.api.mock.calls.some(([url]) => url.endsWith("/save"))).toBe(false);
  });

  it("保存失败保留草稿，重试成功后更新保存状态", async () => {
    mocks.api.mockRejectedValueOnce(new Error("Disk unavailable"));
    await edit("Unsaved role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Unsaved role");
    expect(disk.body).toBe("Custom role");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(status()).toBe(t("knowledge_page.editor.save_failed"));
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(disk.body).toBe("Custom role");
    await act(async () =>
      container
        .querySelector(".document-editor")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true })),
    );
    expect(disk.body).toBe("Unsaved role");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });
});
