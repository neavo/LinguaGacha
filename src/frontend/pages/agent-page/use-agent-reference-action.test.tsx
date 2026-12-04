import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import type { AgentReference } from "@shared/agent-reference";
import { AgentFileContext } from "./agent-file-context";
import { useAgentReferenceAction } from "./use-agent-reference-action";

const mocks = vi.hoisted(() => ({
  copy: vi.fn(async () => undefined),
  menu_items: vi.fn(),
  can_open: vi.fn(() => true),
}));

vi.mock("./use-agent-file-action", async (original) => ({
  ...(await original<typeof import("./use-agent-file-action")>()),
  useAgentCopyText: () => mocks.copy,
  useAgentFileAction: () => ({
    pending: false,
    can_open: mocks.can_open,
    run: vi.fn(),
    menu_items: mocks.menu_items,
  }),
}));

describe("useAgentReferenceAction", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let latest: ReturnType<typeof useAgentReferenceAction>;

  beforeEach(() => {
    mocks.copy.mockClear();
    mocks.can_open.mockReset().mockReturnValue(true);
    mocks.menu_items
      .mockReset()
      .mockReturnValue([{ label: "agent_page.document.open", run: vi.fn() }]);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
  });

  /** 捕获 Hook 返回值，隔离菜单组件只测分发规则。 */
  function Probe(): JSX.Element | null {
    latest = useAgentReferenceAction();
    return null;
  }

  /** 按需挂载导航与文件上下文。 */
  async function mount(navigate?: (route: string) => void): Promise<void> {
    const content = (
      <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat", active: true }}>
        <Probe />
      </AgentFileContext>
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
  }

  it("无导航上下文时技能与工作区引用降级为仅复制，有上下文时触发跳转", async () => {
    const skill: AgentReference = { kind: "skill", name: "review" };
    const workspace: AgentReference = { kind: "workspace", path: "data/a.json" };
    const open_annotation = vi.fn();

    await mount();
    expect(latest.run_primary(skill, open_annotation)).toBe(false);
    expect(latest.build_menu(skill, open_annotation).items.map((item) => item.label)).toEqual([
      "agent_page.link.copy",
    ]);
    latest.build_menu(skill, open_annotation).items[0]!.run();
    expect(mocks.copy).toHaveBeenLastCalledWith("review");

    const navigate = vi.fn();
    await mount(navigate);
    act(() => {
      expect(latest.run_primary(skill, open_annotation)).toBe(true);
      expect(latest.run_primary(workspace, open_annotation)).toBe(true);
    });
    expect(navigate.mock.calls).toEqual([["skills"], ["files"]]);
  });

  it("批注与图片引用统一使用打开和复制链接文案，并按类型复制内容", async () => {
    await mount(vi.fn());
    const open_annotation = vi.fn();
    const annotation: AgentReference = {
      kind: "annotation",
      selectedText: "选中原文",
      comment: "批注",
    };

    const annotation_menu = latest.build_menu(annotation, open_annotation);
    expect(annotation_menu.items.map((item) => item.label)).toEqual([
      "agent_page.document.open",
      "agent_page.link.copy",
    ]);
    annotation_menu.items[1]!.run();
    expect(mocks.copy).toHaveBeenLastCalledWith("选中原文");
    expect(latest.run_primary(annotation, open_annotation)).toBe(true);
    expect(open_annotation).toHaveBeenCalledOnce();

    const image: AgentReference = { kind: "image", path: "uploads/shot.png" };
    const image_menu = latest.build_menu(image, open_annotation);
    expect(image_menu.items.map((item) => item.label)).toEqual([
      "agent_page.document.open",
      "agent_page.link.copy",
    ]);
    image_menu.items[1]!.run();
    expect(mocks.copy).toHaveBeenLastCalledWith("uploads/shot.png");
  });
});
