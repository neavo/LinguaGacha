import type { Locale } from "@domain/app-language";
import { createProjectChangeSignalStore } from "@frontend/app/state/project-change-signal-store";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AppearanceContext } from "@frontend/app/appearance/appearance-context";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { DOCUMENT_AUTOSAVE_DELAY_MS } from "@frontend/features/document-editor/use-autosave-document";
import type { KnowledgeFile } from "@shared/project-knowledge";
import { ProjectKnowledgeEditor } from "./page";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  commit: vi.fn(),
  toast: vi.fn(),
  owner: null as string | null,
  project: undefined as
    | {
        pageSnapshots: Map<string, unknown>;
        projectChange: ReturnType<typeof createProjectChangeSignalStore>;
      }
    | undefined,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({ push_error_toast: mocks.toast }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({ commit_project_write: mocks.commit, active_project: mocks.project }),
  useRuntimeSnapshot: () => ({ owner: mocks.owner }),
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

describe("工程知识编辑器", () => {
  const default_text = "# 工程知识\n";
  let root: Root;
  let host: HTMLDivElement;
  let disk: KnowledgeFile;
  const back = vi.fn();

  beforeEach(async () => {
    mocks.owner = null;
    mocks.project = { pageSnapshots: new Map(), projectChange: createProjectChangeSignalStore() };
    mocks.toast.mockReset();
    mocks.api.mockReset();
    mocks.commit
      .mockReset()
      .mockImplementation(async ({ run }: { run: () => Promise<unknown> }) => ({
        payload: await run(),
      }));
    back.mockClear();
    disk = { text: "original", fp: "1" };
    mocks.api.mockImplementation(
      async (url: string, body: { text?: string | null; fp?: string }) => {
        if (url.endsWith("/read")) return { ...disk };
        if (body.fp !== disk.fp) throw new DesktopApiError({ code: "data.revision_conflict" });
        if (url.endsWith("/save")) {
          disk = { text: body.text ?? default_text, fp: String(Number(disk.fp) + 1) };
          return { accepted: true, changes: [], document: { ...disk } };
        }
        throw new Error(url);
      },
    );
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await render();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  async function render(locale: Locale = "zh-CN") {
    await act(async () =>
      root.render(
        <LocaleProvider locale={locale}>
          <AppearanceContext value={APPEARANCE}>
            <TooltipProvider>
              <PageLeaveProvider>
                <ProjectKnowledgeEditor on_back={back} />
              </PageLeaveProvider>
            </TooltipProvider>
          </AppearanceContext>
        </LocaleProvider>,
      ),
    );
  }

  const view = () => EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  const confirmation = () =>
    document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-primary-action"]',
    )!;
  const click = async (label: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) =>
        b.getAttribute("aria-label")?.startsWith(label) || b.textContent?.trim().startsWith(label),
    )!;
    await act(async () => button.click());
  };
  const edit = (text: string) =>
    act(async () =>
      view().dispatch({
        changes: { from: 0, to: view().state.doc.length, insert: text },
        userEvent: "input",
      }),
    );
  const save = () => act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS));
  const finish_delay = () =>
    act(async () =>
      vi.advanceTimersByTimeAsync(Number.parseInt(confirmation().textContent!) * 1_000),
    );

  it("缓存回切复用正文、语言切换刷新模板，自动保存贯通统一写入入口并可返回", async () => {
    await act(async () => root.render(null));
    mocks.api.mockClear();
    await render();
    expect(mocks.api).not.toHaveBeenCalled();

    disk = { ...disk, text: "English template" };
    await render("en-US");
    expect(view().state.doc.toString()).toBe("English template");

    await render("zh-CN");
    await edit("new note");
    await save();
    expect(disk.text).toBe("new note");
    expect(mocks.commit).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "knowledge.save" }),
    );
    await click("返回");
    expect(back).toHaveBeenCalledOnce();
  });

  it("冲突保留草稿，放弃读取最新正文，覆盖先取最新指纹", async () => {
    disk = { text: "external", fp: "2" };
    await edit("draft");
    await save();
    expect(view().state.doc.toString()).toBe("draft");
    await click("放弃修改");
    expect(view().state.doc.toString()).toBe("external");

    disk = { text: "external again", fp: "3" };
    await edit("chosen");
    await save();
    await click("覆盖");
    expect(disk).toEqual({ text: "chosen", fp: "4" });
    expect(mocks.api).toHaveBeenCalledWith("/api/project/knowledge/save", {
      fp: "3",
      text: "chosen",
    });
  });

  it("运行占用锁定编辑与重置，解除后 Ctrl+S 保存，重置接管在途保存并清历史", async () => {
    await click("重置");
    await finish_delay();
    mocks.owner = "batch_translation";
    await render();
    expect(host.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    expect(confirmation().disabled).toBe(true);
    await act(async () => confirmation().click());
    expect(mocks.commit).not.toHaveBeenCalled();
    await click("取消");

    mocks.owner = null;
    await render();
    const hold = Promise.withResolvers<void>();
    const respond = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementationOnce(async (url, body) => {
      await hold.promise;
      return respond(url, body);
    });
    await edit("正在保存");
    await act(async () =>
      host
        .querySelector(".document-editor")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true })),
    );
    await edit("待放弃草稿");
    await click("重置");
    await finish_delay();
    await act(async () => confirmation().click());
    expect(mocks.api.mock.calls.filter(([url]) => url === "/api/project/knowledge/save")).toEqual([
      ["/api/project/knowledge/save", { fp: "1", text: "正在保存" }],
    ]);
    await act(async () => hold.resolve());
    expect(mocks.api.mock.calls.filter(([url]) => url === "/api/project/knowledge/save")).toEqual([
      ["/api/project/knowledge/save", { fp: "1", text: "正在保存" }],
      ["/api/project/knowledge/save", { fp: "2", text: null }],
    ]);
    expect(view().state.doc.toString()).toBe(default_text);
    expect(undo(view())).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("工程文件缺失时保存提示失败但不阻断离开", async () => {
    const missing = new DesktopApiError({ code: "project.not_found" });
    mocks.api.mockRejectedValueOnce(missing);
    await edit("unsaved draft");
    await click("返回");
    expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), missing);
    expect(back).toHaveBeenCalledOnce();
  });
});
