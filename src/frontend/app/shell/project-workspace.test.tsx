import { act, useEffect, useSyncExternalStore, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "@domain/project-settings";
import type { ProjectTranslationStats } from "@shared/project-translation-stats";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { ProjectScopeContext } from "@frontend/app/navigation/project-scope-context";
import type { RouteId } from "@frontend/app/navigation/types";
import type { AgentSubagentIdentity, AgentSubagentSummary } from "@shared/agent-subagent";
import { ProjectTranslationStatsContext } from "@frontend/app/session/project-translation-stats-context";
import { ProjectStore } from "@frontend/app/state/project-store-registry";
import { createRuntimeActivityStore } from "@frontend/app/state/runtime-activity-store";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { ProjectWorkspace } from "./project-workspace";

const leave = vi.hoisted(() => vi.fn<() => Promise<boolean>>(async () => true));
let runtime_activity: ReturnType<typeof createRuntimeActivityStore>;

vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useDesktopState: () => ({ commit_project_write: vi.fn() }),
  useRuntimeSnapshot: () =>
    useSyncExternalStore(runtime_activity.subscribe, runtime_activity.getSnapshot),
}));
vi.mock("@frontend/pages/agent-page/page", () => ({
  AgentPage: (props: {
    active_subagent_id?: string | null;
    on_select_subagent?: (target: AgentSubagentIdentity | null) => void;
  }) => (
    <div data-testid="agent-page" data-active-subagent={props.active_subagent_id ?? ""}>
      <button
        type="button"
        data-testid="open-history-subagent"
        onClick={() => props.on_select_subagent?.({ id: "old-1", persona: "rin" })}
      >
        open-old
      </button>
    </div>
  ),
}));
vi.mock("@frontend/app/navigation/screen-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@frontend/app/navigation/screen-registry")>();
  const stub = (id: RouteId) =>
    function StubPage(): JSX.Element {
      const { register_before_leave } = usePageLeave();
      useEffect(() => register_before_leave(leave), [register_before_leave]);
      return <div data-testid={`page-${id}`}>{id}</div>;
    };
  return {
    SCREEN_REGISTRY: {
      ...actual.SCREEN_REGISTRY,
      proofreading: { ...actual.SCREEN_REGISTRY.proofreading, component: stub("proofreading") },
      glossary: { ...actual.SCREEN_REGISTRY.glossary, component: stub("glossary") },
    },
  };
});

class TestResizeObserver implements ResizeObserver {
  static instances: TestResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  private targets = new Set<Element>();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    TestResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.targets.add(target);
  }
  unobserve(target: Element): void {
    this.targets.delete(target);
  }
  disconnect(): void {
    this.targets.clear();
  }
  emit(entry: ResizeObserverEntry): void {
    if (this.targets.has(entry.target)) this.callback([entry], this);
  }
  static emit(target: Element, width: number): void {
    const entry = { target, contentRect: new DOMRect(0, 0, width, 800) } as ResizeObserverEntry;
    for (const instance of TestResizeObserver.instances) instance.emit(entry);
  }
}

function WorkspaceHarness({ project }: { project: ProjectStore }): JSX.Element {
  const active_route = useSyncExternalStore(project.subscribe_route, project.get_active_route);
  const { prepare_page_leave } = usePageLeave();
  const navigate = (route_id: RouteId) => {
    void (async () => {
      if (
        route_id !== active_route &&
        !(await prepare_page_leave({ kind: "project", projectId: project.snapshot.projectId }))
      ) {
        return;
      }
      project.select_route(route_id);
    })();
  };
  return (
    <AppNavigationProvider
      project_id={project.snapshot.projectId}
      selected_route={active_route}
      navigate_to_route={navigate}
      agent_input_request={null}
      clear_agent_input_request={() => undefined}
    >
      <ProjectScopeContext
        key={project.snapshot.projectId}
        value={{ projectId: project.snapshot.projectId }}
      >
        <ProjectWorkspace project={project} selected={active_route} />
      </ProjectScopeContext>
    </AppNavigationProvider>
  );
}

describe("ProjectWorkspace", () => {
  const partial_stats: ProjectTranslationStats = {
    total_items: 25,
    skipped_count: 1,
    completed_count: 8,
    pending_count: 16,
    completion_percent: 36,
  };
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    runtime_activity = createRuntimeActivityStore();
    vi.clearAllMocks();
    leave.mockResolvedValue(true);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    TestResizeObserver.instances = [];
    await act(async () => root?.unmount());
    host?.remove();
    host = null;
    root = null;
  });

  const create_project = (id = "project-1") =>
    new ProjectStore({
      projectId: id,
      path: `E:/${id}.lg`,
      name: `${id}.lg`,
      temporary: false,
      loaded: true,
      file_count: 3,
      settings: DEFAULT_PROJECT_SETTINGS,
      quality_rule_counts: {
        glossary: 12,
        text_preserve: 0,
        pre_replacement: 4,
        post_replacement: 0,
      },
    });

  async function mount(project: ProjectStore, stats: ProjectTranslationStats | null = null) {
    if (host === null) {
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    }
    await act(async () =>
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <PageLeaveProvider>
              <ProjectTranslationStatsContext value={stats}>
                <WorkspaceHarness project={project} />
              </ProjectTranslationStatsContext>
            </PageLeaveProvider>
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
    return host;
  }

  const panel = (c: HTMLElement, id: "workbench" | "quality" | "subagents") =>
    c.querySelector<HTMLElement>(`.project-workspace__tools-panel[data-group="${id}"]`)!;
  const trigger = (c: HTMLElement, id: "workbench" | "quality" | "subagents") =>
    panel(c, id).querySelector<HTMLButtonElement>(".project-workspace__tools-trigger")!;
  const item = (c: HTMLElement, label: string) =>
    [...c.querySelectorAll<HTMLButtonElement>(".project-workspace__tool-item")].find(
      (node) =>
        (
          node.querySelector(".project-workspace__tool-label") ??
          node.querySelector(".project-workspace__subagent-name")
        )?.textContent === label,
    )!;

  it("窄态双 Tab 互斥展开与收起，激活态/关闭按组归属，预过滤确认随工程卸载", async () => {
    const project = create_project();
    const container = await mount(project, partial_stats);
    const workbench = panel(container, "workbench");
    const quality = panel(container, "quality");

    // 互斥展开、外部点击、Esc 归还焦点、失焦收起。
    await act(async () => trigger(container, "workbench").click());
    expect(workbench.dataset.expanded).toBe("true");
    expect(item(workbench, "校对").querySelector(".app-badge")).not.toBeNull();
    await act(async () => trigger(container, "quality").click());
    expect(workbench.dataset.expanded).toBe("false");
    expect(quality.dataset.expanded).toBe("true");
    expect(item(quality, "术语表").textContent).toContain("12");
    expect(item(quality, "文本保护").textContent).toContain("0");

    await act(async () =>
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    );
    expect(quality.dataset.expanded).toBe("false");

    await act(async () => trigger(container, "quality").click());
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(quality.dataset.expanded).toBe("false");
    expect(document.activeElement).toBe(trigger(container, "quality"));

    await act(async () => trigger(container, "workbench").click());
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(workbench.dataset.expanded).toBe("false");

    // 子页切换与离页保存拦截。
    await act(async () => trigger(container, "quality").click());
    await act(async () => item(container, "术语表").click());
    expect(trigger(container, "quality").textContent).toBe("术语表");
    expect(quality.querySelector(".project-workspace__tools-close")).not.toBeNull();
    expect(workbench.querySelector(".project-workspace__tools-close")).toBeNull();
    expect(container.querySelector('[data-testid="page-glossary"]')).not.toBeNull();

    await act(async () => trigger(container, "workbench").click());
    await act(async () => item(container, "校对").click());
    expect(trigger(container, "workbench").textContent).toBe("校对");
    expect(trigger(container, "quality").textContent).toBe("翻译质量");

    const close = workbench.querySelector<HTMLButtonElement>(".project-workspace__tools-close")!;
    leave.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => close.click());
    expect(container.querySelector('[data-testid="page-proofreading"]')).not.toBeNull();
    await act(async () => close.click());
    expect(container.querySelector('[data-testid="page-proofreading"]')).toBeNull();

    // 预过滤确认留在当前页，切工程后卸载。
    await act(async () => trigger(container, "workbench").click());
    await act(async () => item(container, "校对").click());
    await act(async () => trigger(container, "quality").click());
    await act(async () => item(container, "MTool 优化器").click());
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await mount(create_project("project-2"));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("宽工作区常驻功能并支持再点返回对话，缩窄后恢复折叠菜单", async () => {
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const container = await mount(create_project(), partial_stats);
    const workspace = container.querySelector<HTMLDivElement>(".project-workspace")!;
    const workbench = panel(container, "workbench");
    const quality = panel(container, "quality");

    await act(async () => TestResizeObserver.emit(workspace, 1600));
    expect(workbench.dataset.expanded).toBe("true");
    expect(quality.dataset.expanded).toBe("true");
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      window.dispatchEvent(new Event("blur"));
    });
    expect(workbench.dataset.expanded).toBe("true");

    await act(async () => item(container, "术语表").click());
    expect(item(container, "术语表").getAttribute("aria-current")).toBe("page");
    leave.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => item(container, "术语表").click());
    expect(container.querySelector('[data-testid="page-glossary"]')).not.toBeNull();
    await act(async () => item(container, "术语表").click());
    expect(container.querySelector('[data-testid="page-glossary"]')).toBeNull();

    // 缩窄后再点当前激活项仅收起菜单，保持在当前页。
    await act(async () => item(container, "术语表").click());
    await act(async () => TestResizeObserver.emit(workspace, 1000));
    expect(quality.dataset.expanded).toBe("false");
    await act(async () => trigger(container, "quality").click());
    await act(async () => item(container, "术语表").click());
    expect(quality.dataset.expanded).toBe("false");
    expect(container.querySelector('[data-testid="page-glossary"]')).not.toBeNull();
  });

  it("仅本工程忙碌时禁用预过滤设置，空闲或仅他工程忙碌时恢复", async () => {
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    const project = create_project();
    const container = await mount(project);
    const workspace = container.querySelector<HTMLDivElement>(".project-workspace")!;
    const quality = panel(container, "quality");
    const busy = { batchTranslation: true, agent: false, projectWrite: false };
    const disabled_labels = () =>
      [...quality.querySelectorAll("button:disabled .project-workspace__tool-label")].map(
        (node) => node.textContent,
      );

    await act(async () => trigger(container, "quality").click());
    await act(async () =>
      runtime_activity.applySnapshot({
        revision: 1,
        projects: { [project.snapshot.projectId]: busy },
      }),
    );
    expect(disabled_labels()).toEqual(["MTool 优化器"]);

    await act(async () => TestResizeObserver.emit(workspace, 1600));
    expect(disabled_labels()).toEqual(["MTool 优化器"]);

    await act(async () =>
      runtime_activity.applySnapshot({ revision: 2, projects: { other: busy } }),
    );
    expect(disabled_labels()).toEqual([]);
  });

  it("右侧子代理分组按固定 4 位角色常驻，未分派禁用待命，分派后支持宽窄态切换及新批次不踢出当前阅览", async () => {
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    let current_subagents: readonly AgentSubagentSummary[] = [];
    const listeners = new Set<() => void>();
    const set_subagents = (next: readonly AgentSubagentSummary[]) => {
      current_subagents = next;
      for (const listener of listeners) listener();
    };
    const project = create_project();
    vi.spyOn(project.agentChat, "get_subagents").mockImplementation(() => current_subagents);
    vi.spyOn(project.agentChat, "subscribe_subagents").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });

    const container = await mount(project, partial_stats);
    const workspace = container.querySelector<HTMLDivElement>(".project-workspace")!;
    const sub_panel = panel(container, "subagents");
    const active_subagent = () =>
      container.querySelector<HTMLElement>('[data-testid="agent-page"]')!.dataset.activeSubagent;
    const subagent_buttons = () => [
      ...sub_panel.querySelectorAll<HTMLButtonElement>(".project-workspace__subagent-item"),
    ];
    const subagent_tones = () =>
      subagent_buttons().map(
        (btn) => btn.querySelector<Element>("[data-tone]")?.getAttribute("data-tone") ?? null,
      );

    // 宽态按工作台、翻译质量、子代理顺序排布；无子代理时 4 位角色常驻禁用待命并显示虚圈。
    await act(async () => TestResizeObserver.emit(workspace, 1600));
    expect(
      [...container.querySelectorAll<HTMLElement>(".project-workspace__tools-panel")].map(
        (node) => node.dataset.group,
      ),
    ).toEqual(["workbench", "quality", "subagents"]);
    expect(sub_panel.dataset.expanded).toBe("true");
    expect(
      subagent_buttons().map(
        (btn) => btn.querySelector(".project-workspace__subagent-name")?.textContent,
      ),
    ).toEqual(["柚子", "瑟蕾娜", "凛", "琉璃"]);
    expect(subagent_buttons().every((btn) => btn.disabled)).toBe(true);
    expect(subagent_tones()).toEqual(["dashed", "dashed", "dashed", "dashed"]);
    expect(sub_panel.querySelector(".project-workspace__subagent-elapsed")).toBeNull();

    // 推送 2 只子代理，仅分派到的角色启用并显示中点耗时与状态灯，其余角色保持禁用待命。
    const yuzu: AgentSubagentSummary = {
      id: "sub-1",
      persona: "yuzu",
      status: "running",
      createdAt: 1000,
      endedAt: null,
      activity: "workspace_run",
    };
    const ruri: AgentSubagentSummary = {
      id: "sub-2",
      persona: "ruri",
      status: "success",
      createdAt: 1000,
      endedAt: 5000,
      activity: null,
    };
    await act(async () => set_subagents([yuzu, ruri]));
    expect(subagent_buttons().map((btn) => btn.disabled)).toEqual([false, true, true, false]);
    expect(subagent_tones()).toEqual(["running", "dashed", "dashed", "success"]);
    expect(
      item(container, "琉璃").querySelector(".project-workspace__subagent-main")?.textContent,
    ).toBe("琉璃 · 4s");
    expect(
      item(container, "瑟蕾娜").querySelector(".project-workspace__subagent-main")?.textContent,
    ).toBe("瑟蕾娜");

    // 宽态点击启用角色打开、再点同一项切回主对话。
    await act(async () => item(container, "柚子").click());
    expect(active_subagent()).toBe("sub-1");
    await act(async () => item(container, "柚子").click());
    expect(active_subagent()).toBe("");

    // 窄态下拉同样常驻 4 位角色，选中启用角色后触发器展示角色名，点击 × 退回主对话。
    await act(async () => TestResizeObserver.emit(workspace, 1000));
    await act(async () => trigger(container, "subagents").click());
    expect(subagent_buttons()).toHaveLength(4);
    await act(async () => item(container, "琉璃").click());
    expect(active_subagent()).toBe("sub-2");
    expect(trigger(container, "subagents").textContent).toContain("琉璃");
    const close_btn = sub_panel.querySelector<HTMLButtonElement>(
      ".project-workspace__tools-close",
    )!;
    await act(async () => close_btn.click());
    expect(active_subagent()).toBe("");

    // 正在阅览历史旧子代理时，新批次替换列表不打断阅读，且组头持续展示该角色与 × 关闭入口。
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="open-history-subagent"]')!.click(),
    );
    expect(active_subagent()).toBe("old-1");
    expect(trigger(container, "subagents").textContent).toContain("凛");
    expect(sub_panel.querySelector(".project-workspace__tools-close")).not.toBeNull();
    await act(async () => set_subagents([yuzu]));
    expect(active_subagent()).toBe("old-1");
    expect(trigger(container, "subagents").textContent).toContain("凛");
    expect(subagent_buttons().some((btn) => btn.hasAttribute("data-active"))).toBe(false);
    await act(async () =>
      sub_panel.querySelector<HTMLButtonElement>(".project-workspace__tools-close")!.click(),
    );
    expect(active_subagent()).toBe("");
  });
});
