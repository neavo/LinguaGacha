import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import type { AgentReference } from "@shared/agent-reference";
import { AgentFileContext } from "./agent-file-context";
import { AgentMentionToken } from "./agent-mention-token";

const mocks = vi.hoisted(() => ({
  api_blob: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_blob: mocks.api_blob,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "zh-CN" }),
}));

describe("AgentMentionToken", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mocks.api_blob.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.restoreAllMocks();
  });

  /** 渲染一组只读引用块，按需提供导航上下文。 */
  async function render_tokens(
    items: readonly { reference: AgentReference; label: string }[],
    navigate?: (route: string) => void,
  ): Promise<HTMLDivElement> {
    const content = (
      <TooltipProvider>
        {items.map((item, index) => (
          <AgentMentionToken
            key={index}
            reference={item.reference}
            label={item.label}
            skills={[]}
          />
        ))}
      </TooltipProvider>
    );
    await act(async () =>
      root?.render(
        navigate === undefined ? (
          content
        ) : (
          <AppNavigationProvider
            selected_route="agent"
            project_id="project"
            navigate_to_route={navigate}
            agent_input_request={null}
            clear_agent_input_request={vi.fn()}
          >
            {content}
          </AppNavigationProvider>
        ),
      ),
    );
    return container!;
  }

  it("可交互引用触发跳转与只读批注浮层，无主操作时退化为只读胶囊", async () => {
    const navigate = vi.fn();
    const view = await render_tokens(
      [
        { reference: { kind: "skill", name: "review" }, label: "review" },
        { reference: { kind: "workspace", path: "data/a.json" }, label: "a.json" },
        {
          reference: { kind: "annotation", selectedText: "原文", comment: "批注" },
          label: "原文",
        },
      ],
      navigate,
    );
    const [skill, file, annotation] = view.querySelectorAll<HTMLButtonElement>(
      "button.agent-mention-token",
    );
    await act(async () => skill!.click());
    await act(async () => file!.click());
    expect(navigate.mock.calls).toEqual([["skills"], ["files"]]);

    await act(async () => annotation!.click());
    const panel = document.querySelector(".agent-annotation-panel")!;
    expect(panel.textContent).toContain("原文");
    expect(panel.textContent).toContain("批注");
    expect(panel.querySelector("textarea")).toBeNull();

    // 右键菜单不含删除项，也不渲染孤立分隔线。
    await act(async () =>
      skill!.dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }),
      ),
    );
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent === "app.action.delete")).toBe(false);
    expect(document.querySelector('[role="separator"]')).toBeNull();

    // 缺少导航上下文时，技能引用渲染为非交互 span。
    const static_view = await render_tokens([
      { reference: { kind: "skill", name: "review" }, label: "review" },
    ]);
    expect(static_view.querySelector("button.agent-mention-token")).toBeNull();
    expect(static_view.querySelector("span.agent-mention-token")?.textContent).toBe(
      '@skill("review")',
    );
  });

  it("可图片预览的引用悬停展示缩略图", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:token-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    mocks.api_blob.mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));

    await act(async () =>
      root?.render(
        <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-1", active: true }}>
          <TooltipProvider delay={0}>
            <AgentMentionToken
              reference={{ kind: "file", path: "E:/原稿/page.png" }}
              label="page.png"
              skills={[]}
            />
          </TooltipProvider>
        </AgentFileContext>,
      ),
    );

    const token = container!.querySelector<HTMLButtonElement>("button.agent-mention-token")!;
    await act(async () => {
      token.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      token.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      token.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    });
    expect(
      document.body.querySelector<HTMLImageElement>('[role="tooltip"] img')?.getAttribute("src"),
    ).toBe("blob:token-preview");
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe("E:/原稿/page.png");
  });
});
