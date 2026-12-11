import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { reset_model_auth_for_tests, useAntigravityAuthSnapshot } from "./model-auth-store";
import { DesktopStateProvider } from "./desktop-state-provider";
import { useDesktopState, useProjectChangeSignal, useBatchTaskSnapshot } from "./use-desktop-state";
import { read_json_string } from "@domain/json";
import { empty_batch_task_list_snapshot } from "@shared/batch-task";
import { AGENT_CHAT_EVENT_TOPIC, type AgentChatSnapshot } from "@shared/agent";

const desktop = vi.hoisted(() => ({
  api_get: vi.fn(),
  api_fetch: vi.fn(),
  open_event_stream: vi.fn(),
  report_renderer_error: vi.fn(async () => {}),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (load) => ({
  ...(await load<typeof import("@frontend/app/desktop/desktop-api")>()),
  ...desktop,
}));

const agent_snapshot: AgentChatSnapshot = {
  chatId: "second-chat",
  revision: 1,
  state: "idle",
  model: null,
  pendingDecision: null,
  entries: [],
  skills: [],
  inputQueue: { paused: false, canSendNow: false, items: [] },
  doing: null,
  context: { tokens: null, compactable: false, limits: null },
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenSpeed: null,
  runOutput: null,
  exportedRoundId: null,
};

beforeEach(() => vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock()));
afterEach(() => {
  vi.unstubAllGlobals();
  reset_model_auth_for_tests();
});

it("按打开周期隔离后台工程事件，切换恢复任务与变更并在关闭后丢弃迟到事件", async () => {
  const listeners = new Map<string, EventListener>();
  const close = vi.fn();
  let project_ids = ["first", "second"];
  let task_revision = 1;
  const stream = {
    onopen: () => {},
    addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
    close,
  };
  desktop.open_event_stream.mockReturnValue(stream);
  desktop.api_get.mockImplementation(async (route: string) => {
    const { pathname, searchParams } = new URL(route, "http://localhost");
    if (pathname === "/api/session/projects")
      return {
        projects: project_ids.map((projectId) => ({
          batch_tasks: {
            ...empty_batch_task_list_snapshot(),
            project_path: `${projectId}.lg`,
            revision: task_revision,
          },
          project: {
            projectId,
            path: `${projectId}.lg`,
            name: projectId,
            loaded: true,
            file_count: 0,
          },
        })),
      };
    if (pathname === "/api/agent/snapshot" && searchParams.get("projectId") === "second")
      return { ...agent_snapshot, revision: 2, chatId: "second-recovered" };
    return null;
  });
  desktop.api_fetch.mockImplementation(async (route: string, body?: Record<string, unknown>) => {
    if (route === "/api/settings/app") return { settings: { app_language: "EN" } };
    if (route === "/api/runtime/snapshot")
      return { runtime: { revision: 1, owner: null, projects: {} } };
    if (route === "/api/session/project/snapshot") {
      const projectId = read_json_string(body?.projectId, "first");
      return {
        project: {
          projectId,
          path: `${projectId}.lg`,
          name: projectId,
          loaded: true,
          file_count: 2,
          quality_rule_counts: {
            glossary: 5,
            text_preserve: 1,
            pre_replacement: 0,
            post_replacement: 3,
          },
          settings: { source_language: "EN", target_language: "ZH", mtool_optimizer_enable: false },
        },
      };
    }
    return {
      batch_tasks: {
        ...empty_batch_task_list_snapshot(),
        project_path: `${String(body?.projectId)}.lg`,
        revision: task_revision,
      },
    };
  });

  let state!: ReturnType<typeof useDesktopState>;
  let signal!: ReturnType<typeof useProjectChangeSignal>;
  let task!: ReturnType<typeof useBatchTaskSnapshot>;
  function Probe() {
    state = useDesktopState();
    signal = useProjectChangeSignal();
    task = useBatchTaskSnapshot();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const emit = (topic: string, payload: object) =>
    listeners.get(topic)?.(new MessageEvent(topic, { data: JSON.stringify(payload) }));

  try {
    await act(async () =>
      root.render(
        <DesktopStateProvider>
          <Probe />
        </DesktopStateProvider>,
      ),
    );
    expect(state.initial_state_status).toBe("ready");
    expect(state.project_snapshot.projectId).toBe("first");
    const agent = state.open_projects[1]!.agentChat;
    await act(async () => stream.onopen());
    expect(agent.get_chat_id()).toBe("second-recovered");

    // 后台工程收到重复事件、任务更新与 Agent 重置，不影响前台工程。
    const change = {
      projectId: "second",
      projectPath: "second.lg",
      eventId: "only-second",
      source: "test",
      projectRevision: 1,
      updatedSections: ["knowledge"],
      sectionRevisions: { knowledge: 1 },
      qualityStatisticsScope: "none",
    };
    await act(async () => {
      emit("project.data_changed", change);
      emit("project.data_changed", change);
      emit("batch_task.snapshot_changed", {
        projectId: "second",
        batch_tasks: {
          ...empty_batch_task_list_snapshot(),
          project_path: "second.lg",
          revision: 2,
        },
      });
      emit(AGENT_CHAT_EVENT_TOPIC, {
        projectId: "second",
        type: "snapshot_seed",
        revision: 3,
        snapshot: { ...agent_snapshot, revision: 3, chatId: "second-reset" },
      });
    });
    expect(signal.seq).toBe(0);
    expect(task.revision).toBe(1);

    // 切换后呈现 second 的变更与任务，空任务事件触发补读。
    await act(async () => state.select_project("second"));
    expect(signal.seq).toBe(1);
    expect(task.revision).toBe(2);
    expect(agent.get_chat_id()).toBe("second-reset");
    task_revision = 3;
    await act(async () =>
      emit("batch_task.snapshot_changed", { projectId: "second", batch_tasks: null }),
    );
    expect(task.revision).toBe(3);

    // 切回 first 收到 quality 变更刷新规则计数；关闭 second 后忽略迟到事件。
    await act(async () => state.select_project("first"));
    await act(async () =>
      emit("project.data_changed", {
        projectId: "first",
        projectPath: "first.lg",
        eventId: "quality-first",
        source: "test",
        projectRevision: 2,
        updatedSections: ["quality"],
        sectionRevisions: { quality: 2 },
        qualityStatisticsScope: "all",
      }),
    );
    expect(state.active_project?.snapshot.quality_rule_counts.glossary).toBe(5);

    project_ids = ["first"];
    await act(async () => {
      await state.refresh_projects();
      emit(AGENT_CHAT_EVENT_TOPIC, {
        projectId: "second",
        type: "snapshot_seed",
        revision: 4,
        snapshot: { ...agent_snapshot, revision: 4, chatId: "closed" },
      });
    });
    expect(agent.get_chat_id()).toBe("second-reset");
  } finally {
    await act(async () => root.unmount());
  }
  expect(close).toHaveBeenCalledOnce();
});

it("改名回执原位交接路由与草稿，失败时补读打开周期与最近记录", async () => {
  const source = Object.assign(new EventTarget(), { close: vi.fn(), onopen: () => {} });
  desktop.open_event_stream.mockReturnValue(source);
  let ids = ["first", "second", "third"];
  let recent_projects: { path: string }[] = [];
  const project_payload = (projectId: string) => ({
    project: { projectId, path: `${projectId}.lg` },
  });
  desktop.api_get.mockImplementation(async (route: string) =>
    route === "/api/session/projects" ? { projects: ids.map(project_payload) } : agent_snapshot,
  );
  const pending = Promise.withResolvers<object>();
  const late_collision = new DesktopApiError({ code: "project.already_exists" });
  desktop.api_fetch.mockImplementation(
    async (route: string, body?: { projectId?: string; path?: string }) => {
      if (route === "/api/session/project/rename") {
        if (body?.path === "recent.lg")
          return { settings: { recent_projects: [{ path: "new-name.lg" }] } };
        if (body?.projectId === "second") return pending.promise;
        if (body?.projectId === "first-renamed") throw late_collision;
        return { ...project_payload("first-renamed"), settings: { recent_projects: [] } };
      }
      if (route === "/api/settings/app") return { settings: { recent_projects } };
      if (route === "/api/models/antigravity/check")
        return { snapshot: { instance_id: "startup-check", revision: 1, status: "disconnected" } };
      if (route === "/api/batch-task/snapshot")
        return { batch_tasks: empty_batch_task_list_snapshot() };
      return {};
    },
  );

  let state!: ReturnType<typeof useDesktopState>;
  let auth_instance: string | undefined;
  function Probe() {
    state = useDesktopState();
    auth_instance = useAntigravityAuthSnapshot()?.instance_id;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <DesktopStateProvider>
          <Probe />
        </DesktopStateProvider>,
      ),
    );
    await act(async () => source.onopen());
    expect(auth_instance).toBe("startup-check");

    const [first, second] = state.open_projects;
    const text = '草稿 @upload_file("uploads/proof.txt")';
    second!.select_route("files");
    second!.agentChat.get_input().draft.write(text);

    // 改名期间并发 refresh 不移除原位工程，回执后原位交接路由与草稿。
    let rename!: Promise<void>;
    let refresh!: ReturnType<typeof state.refresh_projects>;
    await act(async () => {
      rename = state.rename_project({ projectId: "second" }, "second-renamed");
      ids = ["first", "third"];
      refresh = state.refresh_projects();
    });
    expect(state.open_projects[1]).toBe(second);
    await act(async () => {
      ids = ["first", "third", "second-renamed"];
      pending.resolve({
        ...project_payload("second-renamed"),
        settings: { recent_projects: [{ path: "second-renamed.lg", name: "second-renamed.lg" }] },
      });
      await Promise.all([rename, refresh]);
    });
    expect(state.open_projects.map(({ snapshot }) => snapshot.projectId)).toEqual([
      "first",
      "second-renamed",
      "third",
    ]);
    expect(state.active_project).toBe(first);
    expect(state.open_projects[1]!.get_active_route()).toBe("files");
    expect(state.open_projects[1]!.agentChat.get_input().draft.read().text).toBe(text);
    expect(second!.agentChat.get_controls().transport).toBe("disconnected");

    // 活动工程改名保持焦点；撞名失败后补读实际打开周期与最近记录。
    first!.select_route("files");
    await act(async () => state.rename_project({ projectId: "first" }, "first-renamed"));
    expect(state.active_project?.snapshot.projectId).toBe("first-renamed");

    ids = ["third", "second-renamed", "first-restored"];
    recent_projects = [{ path: "first.lg" }];
    await act(async () => {
      await expect(state.rename_project({ projectId: "first-renamed" }, "occupied")).rejects.toBe(
        late_collision,
      );
    });
    expect(new Set(state.open_projects.map(({ snapshot }) => snapshot.projectId))).toEqual(
      new Set(ids),
    );
    expect(state.settings_snapshot.recent_projects[0]?.path).toBe("first.lg");

    await act(async () => state.rename_project({ path: "recent.lg" }, "new-name"));
    expect(state.settings_snapshot.recent_projects[0]?.path).toBe("new-name.lg");
  } finally {
    await act(async () => root.unmount());
  }
});
