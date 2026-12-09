import { DOCUMENT_AUTOSAVE_DELAY_MS } from "@frontend/features/document-editor/use-autosave-document";
const runtime_state = vi.hoisted(() => ({ owner: null as "agent" | null }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ projects: { project: { agent: runtime_state.owner === "agent" } } }),
}));
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { AppearanceContext } from "@frontend/app/appearance/appearance-context";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import type { AgentSkillDocument, AgentSkillIdentity } from "@shared/agent-skills";
import { create_text_resolver } from "@shared/i18n";
import { SkillEditor } from "./skill-editor";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
const t = create_text_resolver("zh-CN");
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));

const APPEARANCE = {
  resolved_theme: "light" as const,
  theme_preference: "light" as const,
  font_preference: "system" as const,
  font_size_preference: "normal" as const,
  set_font_size_preference: () => {},
  set_theme_preference: () => {},
  set_font_preference: () => {},
};

describe("技能编辑工作面", () => {
  let root: Root | undefined;
  let container: HTMLDivElement;

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    container?.remove();
    mocks.api.mockReset();
    runtime_state.owner = null;
    vi.useRealTimers();
  });

  const status = () => container.querySelector(".document-editor__status-label")?.textContent;

  async function render(source: "user" | "builtin", failure?: Error) {
    const skill: AgentSkillIdentity = { source, name: "sample" };
    let saved_document: AgentSkillDocument = {
      name: "sample",
      description: "Single line",
      body: "Body",
    };
    mocks.api.mockImplementation(
      async (url: string, body: { path?: string; document?: AgentSkillDocument }) => {
        if (url.endsWith("/save") && body.document) saved_document = body.document;
        return url.endsWith("/tree")
          ? {
              skill,
              entries: [
                { path: "SKILL.md", kind: "file" },
                { path: "reference.md", kind: "file" },
              ],
            }
          : {
              skill,
              path: body.path,
              revision: "one",
              size: 32,
              text: "Body",
              ...(body.path === "SKILL.md" ? { document: saved_document } : {}),
            };
      },
    );
    if (failure) mocks.api.mockRejectedValueOnce(failure);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext value={APPEARANCE}>
            <TooltipProvider>
              <PageLeaveProvider>
                <SkillEditor skill={skill} on_back={() => {}} />
              </PageLeaveProvider>
            </TooltipProvider>
          </AppearanceContext>
        </LocaleProvider>,
      ),
    );
  }

  it("初次加载失败可重进恢复，顶栏整包删除经倒计时确认后清除编辑内容", async () => {
    await render("user", new DesktopApiError({ code: "file.not_found" }));
    expect(container.textContent).toContain(t("app.feedback.content_unavailable"));
    await act(async () => root!.unmount());
    container.remove();

    await render("user");
    vi.useFakeTimers();
    const del = [
      ...container.querySelectorAll<HTMLButtonElement>(".document-editor__toolbar button"),
    ].find((b) => b.getAttribute("aria-label") === "删除")!;
    await act(async () => del.click());
    const confirm = document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-primary-action"]',
    )!;
    await act(async () => confirm.click());
    expect(mocks.api.mock.calls.some(([url]) => url === "/api/skills/delete")).toBe(false);
    await act(async () =>
      vi.advanceTimersByTimeAsync(Number.parseInt(confirm.textContent!) * 1_000),
    );
    await act(async () => confirm.click());
    expect(mocks.api).toHaveBeenCalledWith("/api/skills/delete", {
      source: "user",
      name: "sample",
    });
    expect(container.querySelector(".cm-content")).toBeNull();
  });

  it("用户主文件展示字段正文并可切换普通文件；Agent 占用与内置技能均只读且可浏览", async () => {
    await render("user");
    expect(container.querySelector(".cm-content")?.textContent).toContain(
      "description: Single line",
    );
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".skill-tree__select")]
        .find((b) => b.textContent === "reference.md")!
        .click(),
    );
    expect(container.querySelector(".cm-content")?.textContent).toBe("Body");
    await act(async () => root!.unmount());
    container.remove();

    runtime_state.owner = "agent";
    await render("user");
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    await act(async () => root!.unmount());
    container.remove();

    runtime_state.owner = null;
    await render("builtin");
    expect(container.querySelector(".document-editor__status")).toBeNull();
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".skill-tree__select")]
        .find((b) => b.textContent === "reference.md")!
        .click(),
    );
    expect(container.querySelector(".document-editor__path")?.textContent).toContain(
      "reference.md",
    );
  });

  it("自动保存保留编辑会话与选区，无效元数据标错，放弃修改恢复并清除撤销历史", async () => {
    await render("user");
    vi.useFakeTimers();
    const view = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
    const original = view.state.doc.toString();
    const from = original.indexOf("Single line");
    await act(async () =>
      view.dispatch({
        changes: { from, to: from + "Single line".length, insert: 'A: "quote" # tag' },
        userEvent: "input",
      }),
    );
    await act(async () => view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }));
    await act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(status()).toBe(t("knowledge_page.editor.saved"));
    expect(EditorView.findFromDOM(container.querySelector(".cm-content")!)).toBe(view);
    expect(view.state.selection.main.to).toBe(view.state.doc.length);

    await act(async () => expect(undo(view)).toBe(true));
    const name_start = original.indexOf("sample");
    await act(async () =>
      view.dispatch({ changes: { from: name_start, to: name_start + "sample".length } }),
    );
    expect(view.contentDOM.getAttribute("aria-invalid")).toBe("true");
    const discard = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === t("knowledge_page.editor.discard"),
    )!;
    await act(async () => discard.click());
    const restored = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
    expect(restored.state.doc.toString()).toContain('description: A: "quote" # tag');
    expect(undo(restored)).toBe(false);
  });
});
