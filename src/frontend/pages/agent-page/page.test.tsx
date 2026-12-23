import { Blob } from "node:buffer"; // 与 Vitest 的 `URL.createObjectURL` 共用 Node 实现，避免读取 jsdom 私有字段。
import { act, StrictMode, useEffect, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { ProjectScopeContext } from "@frontend/app/navigation/project-scope-context";
import { AgentMentionToken } from "./agent-mention-token";
import { AgentMarkdown } from "./agent-markdown";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  blob: vi.fn(),
  toast: vi.fn(),
  mounts: vi.fn(),
  unmounts: vi.fn(),
  navigate: vi.fn(),
  reset: vi.fn(async () => undefined),
  session: "session-1",
  can_reset: false,
  project_busy: false,
  needs_response: false,
  draft_image: false,
  saved: null as unknown,
  t: (k: string) => k,
  get: (): unknown => mocks.saved,
  set: (_k: string, v: unknown): void => {
    mocks.saved = v;
  },
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({
  api_fetch: mocks.api,
  open_external_url: vi.fn(),
  api_blob: mocks.blob,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({ useI18n: () => ({ t: mocks.t }) }));
vi.mock("@frontend/app/appearance/appearance-context", () => ({
  useAppearance: () => ({ resolved_theme: "light", font_size_preference: "normal" }),
}));
vi.mock("@frontend/app/navigation/navigation-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/navigation/navigation-context")>()),
  useAppNavigation: () => ({ agent_input_request: null, navigate_to_route: mocks.navigate }),
}));
vi.mock("@frontend/app/session/agent/agent-chat-context", async (original) => ({
  ...(await original<typeof import("@frontend/app/session/agent/agent-chat-context")>()),
  useAgentChatId: () => mocks.session,
  useAgentCanReset: () => mocks.can_reset,
  useAgentChatActions: () => ({ reset: mocks.reset }),
  useAgentControls: () => ({ pendingQuestion: mocks.needs_response ? { id: "q-1" } : null }),
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({
    projects: mocks.project_busy
      ? { "project-1": { agent: true, batchTranslation: false, projectWrite: false } }
      : {},
  }),
}));
vi.mock("@frontend/app/session/project-lifecycle/project-lifecycle-context", () => ({
  useProjectLifecycle: () => ({ busy: false }),
}));
vi.mock("@frontend/app/session/project-session-ui-state-context", () => ({
  useProjectSessionUiState: () => ({
    get_page_ui_state: mocks.get,
    set_page_ui_state: mocks.set,
  }),
}));
vi.mock("./agent-conversation", () => ({
  AgentConversation: function Conversation({
    active,
    active_subagent_id,
  }: {
    active?: boolean;
    active_subagent_id?: string | null;
  }): JSX.Element {
    useEffect(() => {
      mocks.mounts();
      return () => mocks.unmounts();
    }, []);
    return (
      <div
        data-testid="agent-conversation"
        data-active={String(active ?? true)}
        data-subagent-id={active_subagent_id ?? ""}
      >
        <textarea defaultValue="草稿" />
        {mocks.draft_image && (
          <AgentMentionToken
            reference={{ kind: "image", path: "work/chart.png" }}
            label="chart.png"
            skills={[]}
          />
        )}
        <AgentMarkdown
          text="[报告](work/report.md)\n\n[图片](work/chart.png)\n\n[JSON](work/data.json)"
          streaming={false}
        />
      </div>
    );
  },
}));

import { AgentPage } from "./page";

describe("AgentPage", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.blob
      .mockReset()
      .mockResolvedValue(new Blob([new Uint8Array([0, 255])], { type: "image/png" }));
    mocks.session = "session-1";
    mocks.can_reset = false;
    mocks.project_busy = false;
    mocks.needs_response = false;
    mocks.draft_image = false;
    mocks.saved = null;
    mocks.mounts.mockClear();
    mocks.unmounts.mockClear();
    mocks.navigate.mockReset();
    mocks.reset.mockReset().mockResolvedValue(undefined);
    mocks.api.mockReset().mockImplementation(async (_r: string, body: { path: string }) => ({
      chatId: mocks.session,
      path: body.path,
      kind: "file",
      name: decodeURIComponent(body.path.split("/").at(-1)!),
      preview: body.path.endsWith(".png")
        ? "image"
        : body.path.endsWith(".json")
          ? "json"
          : "markdown",
      content: body.path.endsWith(".json") ? '{"id":1}' : "# 结论\n\n![配图](./chart%20%23.png)",
    }));
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  const render = () => act(async () => root.render(<AgentPage />));
  const click = (el: Element | null) => {
    expect(el).not.toBeNull();
    return act(async () => (el as HTMLElement).click());
  };
  const open_link = (path: string) => click(container.querySelector(`a[href="${path}"]`));
  const tab = (name: string) =>
    [...container.querySelectorAll('[role="tab"]')].find((el) => el.textContent === name) ?? null;

  it("Markdown/JSON/图片与内联图片均复用标签并保活对话选区，关闭释放 Blob URL", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    mocks.draft_image = true;
    await render();

    const input = container.querySelector("textarea")!;
    input.value = "继续编辑";
    input.setSelectionRange(1, 3);

    // Markdown 文档 + 配图加载与释放
    await open_link("work/report.md");
    const doc_img_src = container.querySelector(".agent-document img")?.getAttribute("src");
    expect(doc_img_src).toMatch(/^blob:/);
    await click(container.querySelector(".agent-pages__close"));
    expect(revoke).toHaveBeenCalledWith(doc_img_src);
    expect(document.activeElement).toBe(input.closest('[role="tabpanel"]'));

    // JSON 标签重复打开刷新内容且不建重复面板
    await open_link("work/data.json");
    const view = EditorView.findFromDOM(
      container.querySelector(".agent-code-document .cm-content")!,
    )!;
    await click(container.querySelector('[role="tab"]'));
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["继续编辑", 1, 3]);
    const updated_json = {
      chatId: "session-1",
      path: "work/data.json",
      kind: "file",
      name: "data.json",
      preview: "json",
      content: '{"updated":true}',
    };
    mocks.api.mockResolvedValueOnce(updated_json).mockResolvedValueOnce(updated_json);
    await open_link("work/data.json");
    expect(container.querySelectorAll(".agent-code-document")).toHaveLength(1);
    expect(JSON.parse(view.state.doc.toString())).toEqual({ updated: true });

    // 内联图片打开标签并与正文链接复用同一画布，关闭释放 Blob
    await click(container.querySelector('[role="tab"]'));
    await click(container.querySelector(".agent-mention-token"));
    expect(tab("chart.png")?.getAttribute("aria-selected")).toBe("true");
    const img_src = container.querySelector(".media-viewport__viewport img")?.getAttribute("src");
    await open_link("work/chart.png");
    expect(container.querySelectorAll(".media-viewport__viewport")).toHaveLength(1);
    await click(tab("chart.png")!.parentElement!.querySelector(".agent-pages__close"));
    expect(revoke).toHaveBeenCalledWith(img_src);
    expect(mocks.mounts).toHaveBeenCalledOnce();
    expect(mocks.unmounts).not.toHaveBeenCalled();
  });

  it("StrictMode 重连按轻量记录恢复标签与滚动位置", async () => {
    await render();
    await open_link("work/report.md");
    const vp = container.querySelector<HTMLElement>(".agent-document")!;
    vp.scrollTop = 80;
    await act(async () => vp.dispatchEvent(new Event("scroll", { bubbles: true })));

    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () =>
      root.render(
        <StrictMode>
          <AgentPage />
        </StrictMode>,
      ),
    );
    expect(container.querySelector(".agent-document")?.scrollTop).toBe(80);
    expect(tab("report.md")?.getAttribute("aria-selected")).toBe("true");
  });

  it("非激活路由显示顶栏待回复提示并按需保活对话，新任务遵循繁忙态并切回对话页", async () => {
    const tab_host = document.body.appendChild(document.createElement("div"));
    mocks.needs_response = true;
    try {
      const render_hosted = (active: boolean) =>
        act(async () =>
          root.render(
            <ProjectScopeContext value={{ projectId: "project-1" }}>
              <AgentPage tabHost={tab_host} active={active} />
            </ProjectScopeContext>,
          ),
        );

      await render_hosted(false);
      const conv_tab = tab_host.querySelector<HTMLButtonElement>('[role="tab"]')!;
      expect(conv_tab.hasAttribute("data-needs-response")).toBe(true);
      expect(mocks.mounts).not.toHaveBeenCalled();

      await render_hosted(true);
      expect(mocks.mounts).toHaveBeenCalledOnce();
      expect(conv_tab.hasAttribute("data-needs-response")).toBe(false);

      await open_link("work/report.md");
      expect(conv_tab.hasAttribute("data-needs-response")).toBe(true);
      const new_task_btn = tab_host.querySelector<HTMLButtonElement>(
        'button[aria-label="agent_page.action.new_task"]',
      )!;
      expect(
        new_task_btn.compareDocumentPosition(conv_tab) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).not.toBe(0);
      await render_hosted(false);
      expect(mocks.unmounts).not.toHaveBeenCalled();

      expect(new_task_btn.disabled).toBe(true);
      mocks.can_reset = true;
      mocks.project_busy = true;
      await render_hosted(true);
      expect(new_task_btn.disabled).toBe(true);

      mocks.project_busy = false;
      await render_hosted(true);
      const confirm = () =>
        click(document.querySelector('[data-slot="alert-dialog-primary-action"]'));
      await click(new_task_btn);
      await confirm();
      expect(mocks.reset).toHaveBeenCalledOnce();
      expect(mocks.navigate).not.toHaveBeenCalled();

      // 功能页重置失败时保留弹窗，原地重试成功后再导航。
      await render_hosted(false);
      mocks.reset.mockRejectedValueOnce(new Error("reset failed"));
      await click(new_task_btn);
      await confirm();
      expect(mocks.navigate).not.toHaveBeenCalled();
      await confirm();
      expect(mocks.navigate).toHaveBeenCalledWith("agent");
    } finally {
      tab_host.remove();
    }
  });

  it("子代理与主对话共用单一保活面板，切入切出透传子代理身份且切离路由时清空释放", async () => {
    const on_select = vi.fn();
    await act(async () =>
      root.render(
        <ProjectScopeContext value={{ projectId: "project-1" }}>
          <AgentPage active active_subagent_id={null} on_select_subagent={on_select} />
        </ProjectScopeContext>,
      ),
    );
    const conv_panel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const conversation = () =>
      container.querySelector<HTMLElement>('[data-testid="agent-conversation"]')!;
    expect(conv_panel.className).toContain("flex-1");
    expect(conv_panel.hidden).toBe(false);
    expect(conversation().dataset.subagentId).toBe("");

    await act(async () =>
      root.render(
        <ProjectScopeContext value={{ projectId: "project-1" }}>
          <AgentPage active active_subagent_id="42" on_select_subagent={on_select} />
        </ProjectScopeContext>,
      ),
    );
    expect(mocks.mounts).toHaveBeenCalledOnce();
    expect(mocks.unmounts).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);
    expect(conv_panel.hidden).toBe(false);
    expect(conversation().dataset.active).toBe("true");
    expect(conversation().dataset.subagentId).toBe("42");

    // 切离对话路由时停止传入子代理身份以便卸载只读视口并释放订阅，主对话壳层继续保活。
    await act(async () =>
      root.render(
        <ProjectScopeContext value={{ projectId: "project-1" }}>
          <AgentPage active={false} active_subagent_id="42" on_select_subagent={on_select} />
        </ProjectScopeContext>,
      ),
    );
    expect(conversation().dataset.active).toBe("false");
    expect(conversation().dataset.subagentId).toBe("");
    expect(mocks.unmounts).not.toHaveBeenCalled();
  });
});
