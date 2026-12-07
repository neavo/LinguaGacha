import { normalize_model_selection } from "@domain/model";
import { EditorView } from "@codemirror/view";
import { act, useEffect, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentChatSnapshot } from "@shared/agent";
import { create_text_resolver } from "@shared/i18n";
import { empty_batch_task_list_snapshot } from "@shared/batch-task";
import { PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY } from "@frontend/features/project-language/project-language-preference";
import {
  apply_antigravity_auth_snapshot,
  reset_model_auth_for_tests,
} from "./state/model-auth-store";
import {
  create_desktop_bridge_api_mock,
  type DesktopBridgeApiMockOverrides,
} from "../../test/desktop-bridge-mock";
import { usePageLeave } from "./navigation/page-leave-context";
import App from "./index";

const desktop = vi.hoisted(() => ({
  api_get: vi.fn(),
  api_fetch: vi.fn(),
  open_event_stream: vi.fn(),
}));
const save = vi.hoisted(() => vi.fn<() => Promise<boolean>>());

vi.mock("./desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("./desktop/desktop-api")>()),
  ...desktop,
}));
vi.mock("@frontend/widgets/app-content-state", async (original) => {
  const { AppContentState } =
    await original<typeof import("@frontend/widgets/app-content-state")>();
  return {
    /** 更新用例借启动占位挂载保存回调，避免引入具体业务编辑页。 */
    AppContentState(props: ComponentProps<typeof AppContentState>) {
      const { register_before_leave } = usePageLeave();
      useEffect(() => register_before_leave(save), [register_before_leave]);
      return <AppContentState {...props} />;
    },
  };
});

let container: HTMLDivElement;
let root: Root;
let stream: { onopen: () => void; addEventListener: () => void; close: () => void };

beforeEach(() => {
  vi.resetAllMocks();
  desktop.api_fetch.mockResolvedValue({});
  stream = { onopen: () => {}, addEventListener: () => {}, close: () => {} };
  desktop.open_event_stream.mockReturnValue(stream);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.removeItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
  localStorage.removeItem("lg-antigravity-risk-acknowledged");
  reset_model_auth_for_tests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render_app(overrides: DesktopBridgeApiMockOverrides): Promise<void> {
  vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock(overrides));
  await act(async () => root.render(<App />));
}

it("更新重启等待页面保存，保存失败后允许重试", async () => {
  const saved = Promise.withResolvers<boolean>();
  save.mockReturnValueOnce(saved.promise).mockResolvedValueOnce(true);
  desktop.api_get.mockReturnValue(new Promise(() => {})); // 保持启动占位，使保存回调在更新期间保持挂载。
  const launchUpdate = vi.fn(async () => ({ status: "launched" as const }));
  await render_app({
    methods: {
      checkUpdate: async () => ({
        latest_version: "1.2.4",
        release_url: "https://example.com/release",
        release_notes: "",
      }),
      downloadUpdate: async ({ latest_version }) => ({
        status: "downloaded",
        latest_version,
        release_url: "https://example.com/release",
        zip_path: "update.zip",
      }),
      launchUpdate,
    },
  });
  const confirm_update = () =>
    document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!.click();
  await act(async () => confirm_update()); // 第一次确认下载，第二次确认重启。
  await act(async () => confirm_update());
  expect(save).toHaveBeenCalledOnce();
  expect(launchUpdate).not.toHaveBeenCalled();
  await act(async () => saved.resolve(false));
  expect(launchUpdate).not.toHaveBeenCalled();
  await act(async () => confirm_update());
  expect(launchUpdate).toHaveBeenCalledExactlyOnceWith({
    latest_version: "1.2.4",
    zip_path: "update.zip",
  });
});

it.each([true, false])("关闭确认按托盘能力 %s 提供操作，只有退出等待保存", async (supported) => {
  desktop.api_get.mockReturnValue(new Promise(() => {}));
  save.mockResolvedValue(true);
  const quitApp = vi.fn();
  const minimizeToTray = vi.fn(async () => {});
  const onWindowCloseRequest = vi.fn((_open: () => void) => () => {});
  await render_app({
    shell: { supportsMinimizeToTray: supported },
    methods: { quitApp, minimizeToTray, onWindowCloseRequest },
  });
  const open = onWindowCloseRequest.mock.calls[0]![0];
  await act(async () => open());
  const action = (slot: string) =>
    document.querySelector<HTMLButtonElement>(`[data-slot="alert-dialog-${slot}"]`);
  expect(Boolean(action("secondary-action"))).toBe(supported);
  if (supported) {
    await act(async () => action("primary-action")!.click());
    expect(save).not.toHaveBeenCalled();
    expect(action("primary-action")).toBeNull();
    expect(minimizeToTray).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(minimizeToTray).toHaveBeenCalledOnce());
    await act(async () => open());
  }
  const quit = action(supported ? "secondary-action" : "primary-action")!;
  await act(async () => quit.click());
  expect(save).toHaveBeenCalledOnce();
  expect(quitApp).toHaveBeenCalledOnce();
});

const temporary_project = {
  projectId: "temporary-project",
  path: "E:/projects/project.lg",
  name: "project.lg",
  temporary: true,
  loaded: true,
  file_count: 0,
};
const project = {
  projectId: "saved-project",
  path: "E:/sources/Story.lg",
  name: "Story.lg",
  temporary: false,
  loaded: true,
  file_count: 0,
};
const agent: AgentChatSnapshot = {
  chatId: "created-chat",
  revision: 1,
  state: "idle",
  pendingDecision: null,
  entries: [],
  skills: [],
  inputQueue: { paused: false, canSendNow: true, items: [] },
  doing: null,
  context: { tokens: null, compactable: false, limits: null },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenSpeed: null,
  runOutput: null,
  exportedRoundId: null,
};

function start_without_project(
  snapshot: Promise<AgentChatSnapshot> = Promise.resolve(agent),
): void {
  desktop.api_get.mockImplementation(async (route: string) => {
    if (route === "/api/models/selection")
      return {
        models: [],
        search_models: [],
        providers: [],
        model_selection: normalize_model_selection({}),
      };
    if (route === "/api/session/projects") return { projects: [] };
    if (route === `/api/agent/snapshot?projectId=${temporary_project.projectId}`) return agent;
    if (route === `/api/agent/snapshot?projectId=${project.projectId}`) return snapshot;
    return {};
  });
  desktop.api_fetch.mockImplementation(async (route: string) => {
    switch (route) {
      case "/api/models/auth/snapshot":
        return { snapshot: { instance_id: "host", revision: 0, connected: false, login: null } };
      case "/api/settings/app":
      case "/api/settings/recent-projects/add":
        return { settings: { app_language: "ZH", project_save_mode: "SOURCE" } };
      case "/api/runtime/snapshot":
        return { runtime: { revision: 1, owner: null, projects: {} } };
      case "/api/session/project/default-name":
        return { project_name: "Story" };
      case "/api/session/project/create-temporary":
        return { project: temporary_project };
      case "/api/session/project/save-temporary":
        return { project, settings: { app_language: "ZH", project_save_mode: "SOURCE" } };
      case "/api/skills/snapshot":
        return { skills: [] };
      case "/api/agent/skills":
        return [];
      case "/api/batch-task/snapshot":
        return { batch_tasks: empty_batch_task_list_snapshot() };
      case "/api/agent/message":
        return { revision: agent.revision, status: "accepted" };
      default:
        return {};
    }
  });
}

const editor = () => EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
const button = (name: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

it("临时工程创建期间保留标题栏，失败后显示人工恢复入口并通知宿主", async () => {
  start_without_project();
  const request = Promise.withResolvers<never>();
  const original = desktop.api_fetch.getMockImplementation()!;
  desktop.api_fetch.mockImplementation((route, ...args) =>
    route === "/api/session/project/create-temporary" ? request.promise : original(route, ...args),
  );
  const rendererReady = vi.fn();
  await render_app({ methods: { rendererReady } });
  const titlebar = container.querySelector(".shell-topbar");
  const empty = create_text_resolver("zh-CN")("app.workspace.projects_empty");
  expect(titlebar).not.toBeNull();
  expect(container.textContent).not.toContain(empty);
  expect(rendererReady).not.toHaveBeenCalled();
  await act(async () => request.reject(new Error("create failed")));
  expect(container.querySelector(".shell-topbar")).toBe(titlebar);
  expect(container.textContent).toContain(empty);
  await vi.waitFor(() => expect(rendererReady).toHaveBeenCalledOnce());
});

it("冷启动进入临时工程，首条消息先转正再交给新会话", async () => {
  const snapshot = Promise.withResolvers<AgentChatSnapshot>();
  start_without_project(snapshot.promise);
  const source_path = "E:/sources/story.txt";

  await render_app({ methods: { getPathForFile: () => source_path } });
  await act(async () => stream.onopen());
  await vi.waitFor(() => expect(container.querySelector(".cm-content")).not.toBeNull());
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", {
    value: { types: ["Files"], files: [new File(["story"], "story.txt")] },
  });
  await act(async () => container.querySelector(".cm-content")!.dispatchEvent(drop));
  const draft = editor().state.doc.toString();
  expect(draft).toContain(`@file("${source_path}")`);
  expect(desktop.api_fetch).toHaveBeenCalledWith(
    "/api/session/project/create-temporary",
    expect.objectContaining({ languages: expect.any(Object) }),
  );
  const send = container.querySelector<HTMLButtonElement>(".agent-composer__submit")!;
  await act(async () => send.click());
  expect(desktop.api_fetch).toHaveBeenCalledWith("/api/session/project/default-name", {
    source_paths: [source_path],
  });
  expect(desktop.api_fetch).toHaveBeenCalledWith("/api/session/project/save-temporary", {
    projectId: temporary_project.projectId,
    path: project.path,
    allow_conflict_suffix: true,
  });
  expect(desktop.api_fetch.mock.calls.some(([route]) => route === "/api/agent/message")).toBe(
    false,
  );
  await act(async () => snapshot.resolve(agent));
  const messages = desktop.api_fetch.mock.calls.filter(([route]) => route === "/api/agent/message");
  expect(messages).toEqual([
    [
      "/api/agent/message",
      expect.objectContaining({
        projectId: project.projectId,
        chatId: agent.chatId,
        text: draft,
      }),
    ],
  ]);
});

it("侧栏创建入口复用已有临时工程且不弹语言或保存对话框", async () => {
  start_without_project();
  localStorage.setItem(
    PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
    JSON.stringify({
      source_language: "EN",
      target_language: "ZH",
    }),
  );
  const pickProjectSavePath = vi.fn(async () => ({ canceled: false, paths: [project.path] }));
  await render_app({ methods: { pickProjectSavePath } });
  await vi.waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
  await act(async () => button("创建工程").click());
  expect(pickProjectSavePath).not.toHaveBeenCalled();
  const create_requests = desktop.api_fetch.mock.calls.filter(
    ([route]) => route === "/api/session/project/create-temporary",
  );
  expect(create_requests).toHaveLength(2);
  expect(create_requests[0]?.[1]).toEqual({
    languages: { source_language: "EN", target_language: "ZH" },
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('[aria-current="page"]')?.textContent).toContain(
    create_text_resolver("zh-CN")("project.temporary.name"),
  );
  expect(desktop.api_fetch.mock.calls.some(([route]) => route === "/api/agent/message")).toBe(
    false,
  );
});

it("关闭最后一个工程后静默创建新的临时工程", async () => {
  start_without_project();
  await render_app({});
  await vi.waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
  expect(
    desktop.api_fetch.mock.calls.filter(
      ([route]) => route === "/api/session/project/create-temporary",
    ),
  ).toHaveLength(1);

  await act(async () => button("更多").click());
  const close = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === "关闭工程",
  );
  if (close === undefined) throw new Error("缺少关闭工程操作");
  await act(async () => close.click());
  const confirm = document.querySelector<HTMLButtonElement>(
    '[data-slot="alert-dialog-primary-action"]',
  );
  if (confirm === null) throw new Error("缺少关闭确认操作");
  await act(async () => confirm.click());

  await vi.waitFor(() =>
    expect(
      desktop.api_fetch.mock.calls.filter(
        ([route]) => route === "/api/session/project/create-temporary",
      ),
    ).toHaveLength(2),
  );
  expect(desktop.api_fetch).toHaveBeenCalledWith("/api/session/project/close", {
    projectId: temporary_project.projectId,
  });
  expect(container.querySelector(".cm-editor")).not.toBeNull();
});

it("临时工程从技能页返回 Agent 时保留草稿并选中预填占位符", async () => {
  start_without_project();
  await render_app({});
  await vi.waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
  await act(async () => editor().dispatch({ changes: { from: 0, insert: "原草稿" } }));
  await act(async () => button("技能").click());
  await act(() => vi.dynamicImportSettled());
  await act(async () => button("安装指南").click());
  const action = document.querySelector<HTMLButtonElement>(
    '[data-slot="alert-dialog-primary-action"]',
  )!;
  await act(async () => action.click());
  const state = editor().state;
  const { from, to } = state.selection.main;
  expect(state.doc.toString()).toBe("原草稿\n请帮我安装这个技能：[在这里输入技能链接]");
  expect(state.sliceDoc(from, to)).toBe("[在这里输入技能链接]");
  expect(
    desktop.api_fetch.mock.calls.some(([route]) => route === "/api/session/project/save-temporary"),
  ).toBe(false);
});

it("首次同时检测到反重力可用且槽位包含反重力时弹 3s 倒计时风险框，确认后记入本地存储不再弹出", async () => {
  vi.useFakeTimers();
  try {
    start_without_project();
    const original_get = desktop.api_get.getMockImplementation()!;
    desktop.api_get.mockImplementation(async (route: string) =>
      route === "/api/models/selection"
        ? {
            search_models: [],
            model_selection: normalize_model_selection({ agent: "ag-1" }),
            models: [
              {
                id: "ag-1",
                provider_id: "antigravity",
                provider_name: "Antigravity",
                model_id: "gemini-4-hydrogen",
                agent_limits: { context_window: 0, max_output_tokens: 0 },
                thinking_level: "HIGH",
                available_thinking_levels: ["HIGH"],
              },
            ],
            providers: [
              { id: "antigravity", group: "llm_preset", name: "Antigravity", icon: null },
            ],
          }
        : original_get(route),
    );

    await render_app({});
    expect(document.querySelector('[data-slot="alert-dialog-description"]')).toBeNull();

    await act(async () => {
      apply_antigravity_auth_snapshot({
        instance_id: "acp-risk",
        revision: 1,
        status: "connected",
      });
    });

    const description = document.querySelector('[data-slot="alert-dialog-description"]');
    expect(description?.textContent).toBe(
      create_text_resolver("zh-CN")("app.model.antigravity_risk_notice"),
    );
    expect(document.querySelector('[data-slot="alert-dialog-cancel"]')).toBeNull();

    const primary = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-primary-action"]',
    )!;
    expect(primary.disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(primary.disabled).toBe(false);
    await act(async () => primary.click());

    expect(localStorage.getItem("lg-antigravity-risk-acknowledged")).toBe("1");
    expect(document.querySelector('[data-slot="alert-dialog-description"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
