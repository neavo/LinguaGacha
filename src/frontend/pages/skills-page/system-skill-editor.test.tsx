import { DOCUMENT_AUTOSAVE_DELAY_MS } from "@frontend/features/document-editor/use-autosave-document";
import { read_skill_editor_document, skill_editor_layout } from "./skill-editor-document";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import type { AgentSystemSkillId } from "@shared/agent-skills";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AppearanceContext } from "@frontend/app/appearance/appearance-context";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { create_text_resolver } from "@shared/i18n";
import { SystemSkillEditor } from "./system-skill-editor";

const t = create_text_resolver("zh-CN");
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  owner: null as "agent" | null,
  settings: {} as Record<string, unknown>,
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ projects: { project: { agent: mocks.owner === "agent" } } }),
  useDesktopState: () => ({ settings_snapshot: mocks.settings }),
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

describe("应用级系统设定编辑", () => {
  let root: Root;
  let container: HTMLDivElement;
  let disk: { body: string; revision: string };
  let hold: (() => Promise<void>) | undefined;
  const back = vi.fn();

  beforeEach(async () => {
    mocks.owner = null;
    mocks.settings = {};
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
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const status = () => container.querySelector(".document-editor__status-label")?.textContent;
  const view = () => EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  const confirmation = () =>
    document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-primary-action"]',
    )!;
  const finish_delay = () =>
    act(async () =>
      vi.advanceTimersByTimeAsync(Number.parseInt(confirmation().textContent!) * 1_000),
    );

  async function render(id: AgentSystemSkillId = "personality") {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <AppearanceContext value={APPEARANCE}>
            <TooltipProvider>
              <PageLeaveProvider>
                <SystemSkillEditor id={id} on_back={back} />
              </PageLeaveProvider>
            </TooltipProvider>
          </AppearanceContext>
        </LocaleProvider>,
      ),
    );
  }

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

  async function open_reset() {
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".document-editor__toolbar button")]
        .find((b) => b.getAttribute("aria-label") === "重置")!
        .click(),
    );
  }

  it("元数据只读、首尾空白免提交；空正文可自动保存，运行占用暂停写入并在空闲后恢复", async () => {
    await render();
    const doc = read_skill_editor_document(view().state.doc.toString());
    for (const field of skill_editor_layout(view().state.doc).fields) {
      await act(async () =>
        view().dispatch({
          changes: { from: field.from, to: field.to, insert: "x" },
          userEvent: "input",
        }),
      );
    }
    expect(read_skill_editor_document(view().state.doc.toString())).toEqual(doc);

    await edit(" \nCustom role\t ");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(mocks.api.mock.calls.filter(([u]) => String(u).endsWith("/save"))).toEqual([]);

    await edit("");
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    mocks.owner = "agent";
    await render();
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(disk.body).toBe("Custom role");
    expect(view().contentDOM.getAttribute("contenteditable")).toBe("false");

    mocks.owner = null;
    await render();
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(disk.body).toBe("");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });

  it("在途保存期间撤销保持已修改直至落盘；保存失败保留草稿，Ctrl+S 重试成功", async () => {
    await render();
    const first = Promise.withResolvers<void>();
    hold = () => first.promise;
    await edit("Saving role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    await act(async () => expect(undo(view())).toBe(true));
    expect(status()).toBe(t("knowledge_page.editor.modified"));
    hold = undefined;
    await act(async () => first.resolve());
    expect(disk.body).toBe("Custom role");
    expect(status()).toBe(t("knowledge_page.editor.saved"));

    mocks.api.mockRejectedValueOnce(new Error("Disk unavailable"));
    await edit("Unsaved role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(status()).toBe(t("knowledge_page.editor.save_failed"));
    expect(disk.body).toBe("Custom role");
    await act(async () =>
      container
        .querySelector(".document-editor")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true })),
    );
    expect(disk.body).toBe("Unsaved role");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });

  it("重置等待在途保存后恢复默认并清历史，确认期间运行占用禁用提交", async () => {
    await render();
    const pending = Promise.withResolvers<void>();
    hold = () => pending.promise;
    await edit("Saving role");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    await edit("Discarded draft");
    await open_reset();
    await finish_delay();

    mocks.owner = "agent";
    await render();
    expect(confirmation().disabled).toBe(true);
    mocks.owner = null;
    await render();

    await act(async () => confirmation().click());
    expect(mocks.api.mock.calls.some(([, body]) => body.body === null)).toBe(false);
    await act(async () => pending.resolve());
    expect(disk.body).toBe("Default role");
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Default role");
    expect(undo(view())).toBe(false);
    expect(back).not.toHaveBeenCalled();
  });

  it("自定义指令绑定独立读写与重置路由", async () => {
    disk = { body: "", revision: "10" };
    await render("instruction");
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/agent/instruction/read",
      {},
      expect.any(AbortSignal),
    );
    expect(read_skill_editor_document(view().state.doc.toString()).name).toBe("instruction");
    await edit("- 禁止自动创建 lg-* 技能");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(mocks.api).toHaveBeenCalledWith("/api/agent/instruction/save", {
      body: "- 禁止自动创建 lg-* 技能",
      revision: "10",
    });
    await open_reset();
    await finish_delay();
    await act(async () => confirmation().click());
    expect(mocks.api).toHaveBeenLastCalledWith("/api/agent/instruction/save", {
      body: null,
      revision: "11",
    });
  });

  it("监听全局配置广播同步外部改动，保留未保存草稿并在版本冲突时支持放弃或覆盖", async () => {
    await render("personality");
    // 1. 干净态（含 Agent 运行锁定只读态）收到外部配置广播时自动拉取最新正文。
    mocks.owner = "agent";
    disk = { body: "Agent updated role", revision: "2" };
    mocks.settings = { updated: 1 };
    await render("personality");
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Agent updated role");
    expect(status()).toBe(t("knowledge_page.editor.saved"));

    // 2. 存在未保存草稿时，外部配置广播不覆盖本地草稿；自动保存撞版本冲突后可放弃或覆盖。
    mocks.owner = null;
    await render("personality");
    await edit("Local draft");
    disk = { body: "External edit", revision: "3" };
    mocks.settings = { updated: 2 };
    await render("personality");
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Local draft");

    mocks.api.mockRejectedValueOnce(
      new DesktopApiError({
        code: "data.revision_conflict",
        message: "conflict",
      }),
    );
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(status()).toBe(t("knowledge_page.editor.conflict"));

    const button = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".document-editor__recovery button")].find(
        (b) => b.textContent === label,
      )!;

    // 覆盖保存使用最新 revision 提交草稿。
    await act(async () => button(t("knowledge_page.editor.overwrite")).click());
    expect(disk.body).toBe("Local draft");
    expect(disk.revision).toBe("4");
    expect(status()).toBe(t("knowledge_page.editor.saved"));

    // 再次制造冲突并点击放弃，恢复为服务端最新正文。
    await edit("Another draft");
    disk = { body: "Server latest", revision: "5" };
    mocks.api.mockRejectedValueOnce(
      new DesktopApiError({
        code: "data.revision_conflict",
        message: "conflict",
      }),
    );
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(status()).toBe(t("knowledge_page.editor.conflict"));
    await act(async () => button(t("knowledge_page.editor.discard")).click());
    expect(read_skill_editor_document(view().state.doc.toString()).body).toBe("Server latest");
    expect(status()).toBe(t("knowledge_page.editor.saved"));
  });
});
