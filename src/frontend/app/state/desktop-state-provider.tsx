import { request_temporary_project } from "@frontend/features/project-lifecycle/request-temporary-project";
import { createBatchTaskSnapshotStore } from "./batch-task-snapshot-store";
import { createProjectChangeSignalStore } from "./project-change-signal-store";
import {
  type JSX,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api_fetch, api_get, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { subscribe_desktop_events } from "@frontend/app/desktop/desktop-events";
import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { create_text_resolver } from "@shared/i18n";
import { resolve_app_locale, type AppLanguage } from "@domain/app-language";
import { is_json_record } from "@domain/json";
import { normalize_setting_snapshot } from "@domain/setting";
import {
  ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC,
  type AntigravityAuthSnapshot,
  MODEL_AUTH_CHANGED_EVENT_TOPIC,
  type ChatGPTAuthSnapshot,
} from "@shared/model-auth";
import { MODEL_CATALOG_UPDATED_EVENT_TOPIC } from "@shared/model-catalog";
import { PROJECT_DATA_SECTIONS, PROJECT_CHANGE_EVENT_TOPIC } from "@shared/project-event";
import { RUNTIME_ACTIVITY_EVENT_TOPIC } from "@shared/runtime-activity";
import { apply_model_catalog_revision } from "./model-catalog-store";
import { apply_antigravity_auth_snapshot, apply_model_auth_snapshot } from "./model-auth-store";
import { normalize_project_change_event } from "./desktop-project-change-normalizer";
import { normalize_section_revisions } from "./desktop-event-payload";
import { useDesktopRecovery } from "./desktop-recovery";
import { useProjectWriteCommitter, type ProjectWriteResult } from "./desktop-project-write";
import { createRuntimeActivityStore } from "./runtime-activity-store";
import { type ProjectStore, ProjectStoreRegistry } from "./project-store-registry";
import {
  DesktopStateContext,
  DesktopStateStoresContext,
  type DesktopStateContextValue,
  type ProjectRenameTarget,
  type ProjectSnapshot,
  type SettingsSnapshotPayload,
} from "./desktop-state-context";

const EMPTY_PROJECT: ProjectSnapshot = {
  path: "",
  temporary: false,
  loaded: false,
  file_count: 0,
  settings: null,
};

/** 全局状态和工程注册表共用一次连接，工程事件永远发给原工程。 */
export function DesktopStateProvider({ children }: { children: ReactNode }): JSX.Element {
  const [empty] = useState(() => ({
    batch_task: createBatchTaskSnapshotStore(),
    projectChange: createProjectChangeSignalStore(),
  }));
  const [runtime] = useState(createRuntimeActivityStore);
  const [status, set_status] = useState<"loading" | "ready" | "error">("loading");
  const [settings, set_settings] = useState(() =>
    normalize_setting_snapshot({
      app_language: window.desktopApp.initialAppLanguage,
    }),
  );
  const app_language = useRef(settings.app_language);
  const [registry] = useState(() => new ProjectStoreRegistry());
  useLayoutEffect(() => {
    app_language.current = settings.app_language;
    const t = create_text_resolver(resolve_app_locale(settings.app_language));
    registry.set_agent_error_handler((error, kind) => {
      push_error_toast(
        t(kind === "restore" ? "agent_page.error.restore" : "agent_page.error.decision"),
        error,
      );
    });
  }, [registry, settings.app_language]);
  const [active_id, set_active_id] = useState<string>();
  const [open_projects, set_open_projects] = useState(() => registry.values());
  const [language_updating, set_language_updating] = useState(false);
  const [default_project_failed, set_default_project_failed] = useState(false);
  const initial_request = useRef(0);
  const projects_request = useRef(0);
  const pending_project_relocation = useRef<Promise<ProjectStore> | null>(null);
  useEffect(
    () => () => {
      projects_request.current++;
      registry.dispose();
    },
    [registry],
  );
  const notify = useCallback(() => set_open_projects(registry.values()), [registry]);
  const store = active_id === undefined ? undefined : registry.get(active_id);
  const project_snapshot = store?.snapshot ?? EMPTY_PROJECT;

  const apply_settings_snapshot = useCallback((payload: SettingsSnapshotPayload) => {
    const next = normalize_setting_snapshot(payload.settings);
    set_settings(next);
    return next;
  }, []);

  const refresh_settings = useCallback(
    async () =>
      apply_settings_snapshot(await api_fetch<SettingsSnapshotPayload>("/api/settings/app", {})),
    [apply_settings_snapshot],
  );

  const refresh_runtime = useCallback(async () => {
    const payload = await api_fetch<{ runtime?: unknown }>("/api/runtime/snapshot", {});
    runtime.applySnapshot(payload.runtime);
    return runtime.getSnapshot();
  }, [runtime]);

  const refresh_tasks = useCallback(async (project: ProjectStore): Promise<void> => {
    const payload = await api_fetch<Record<string, unknown>>("/api/batch-task/snapshot", {
      projectId: project.snapshot.projectId,
    });
    project.update_task(payload);
  }, []);

  const refresh_projects = useCallback(async () => {
    // 等工程搬迁交接保住旧 Store 的草稿。失败由操作发起方反馈。
    const relocation = pending_project_relocation.current;
    if (relocation !== null) await relocation.catch(() => {});
    const token = ++projects_request.current;
    const payload = await api_get<unknown>("/api/session/projects");
    if (token !== projects_request.current) return registry.values();
    registry.replace(payload);
    if (registry.values().length === 0) {
      set_default_project_failed(false);
      set_active_id(undefined);
      notify();
      try {
        const receipt = await request_temporary_project();
        if (token !== projects_request.current) return registry.values();
        if (!registry.update(receipt)) throw new TypeError("Invalid temporary project receipt.");
      } catch (error) {
        if (token !== projects_request.current) return registry.values();
        set_default_project_failed(true);
        push_error_toast(
          create_text_resolver(resolve_app_locale(app_language.current))(
            "app.feedback.create_failed",
          ),
          error,
        );
      }
    }
    const projects = registry.values();
    set_active_id((current) =>
      current && registry.get(current) ? current : projects[0]?.snapshot.projectId,
    );
    notify();
    return projects;
  }, [registry, notify]);

  const select_project = useCallback(
    (projectId: string) => {
      if (registry.get(projectId)) set_active_id(projectId);
    },
    [registry],
  );

  const refresh_snapshot = useCallback(
    async (project: ProjectStore) => {
      const { projectId } = project.snapshot;
      const payload = await api_fetch("/api/session/project/snapshot", { projectId });
      if (registry.get(projectId) === project) {
        registry.update(payload);
        notify();
      }
      return project.snapshot;
    },
    [registry, notify],
  );

  const refresh_project_snapshot = useCallback(
    async () => (store ? refresh_snapshot(store) : EMPTY_PROJECT),
    [store, refresh_snapshot],
  );

  const refresh_manifest = useCallback(
    async (project: ProjectStore) => {
      const { projectId } = project.snapshot;
      const payload = await api_fetch<Record<string, unknown>>("/api/session/project/manifest", {
        projectId,
      });
      if (registry.get(projectId) !== project) return;
      registry.update(payload);
      project.publish_change({
        applied: true,
        source: "refresh_project_state",
        projectRevision: typeof payload.projectRevision === "number" ? payload.projectRevision : 0,
        sectionRevisions: normalize_section_revisions(payload.sectionRevisions) ?? {},
        updatedSections: [...PROJECT_DATA_SECTIONS],
        qualityStatisticsScope: "all",
      });
      notify();
    },
    [registry, notify],
  );

  const refresh_project_state = useCallback(async () => {
    if (store) await refresh_manifest(store);
  }, [store, refresh_manifest]);

  const recovery = useDesktopRecovery({
    project_loaded: project_snapshot.loaded,
    project_path: project_snapshot.path,
    refresh_project_state,
  });
  const { report_state_error } = recovery;

  const apply_project_load = useCallback(
    (payload: unknown): ProjectStore | undefined => {
      const project = registry.update(payload);
      if (project !== undefined) {
        projects_request.current++; // 旧列表可能还未包含新工程。
        set_default_project_failed(false);
        notify();
      }
      return project;
    },
    [registry, notify],
  );

  /** 改名与临时工程转正共用打开周期交接，结果不确定时补读工程和设置。 */
  const commit_project_relocation = useCallback(
    async (projectId: string, request: Promise<SettingsSnapshotPayload>): Promise<ProjectStore> => {
      projects_request.current++; // 使已在途的旧工程列表失效。
      const pending = request
        .then((response) => {
          const project = registry.replace_relocated_project(projectId, response);
          if (project === undefined) throw new TypeError("Invalid project relocation response.");
          set_active_id((current) =>
            current === projectId ? project.snapshot.projectId : current,
          );
          set_default_project_failed(false);
          notify();
          apply_settings_snapshot(response);
          return project;
        })
        .finally(() => {
          pending_project_relocation.current = null;
        });
      pending_project_relocation.current = pending;
      try {
        return await pending;
      } catch (error) {
        if (!(
          error instanceof DesktopApiError &&
          (error.code === "runtime.busy" || error.code === "request.validation_failed")
        )) {
          // 撞名也可能发生在关停之后。让列表决定旧打开周期是否仍有效。
          const results = await Promise.allSettled([refresh_projects(), refresh_settings()]);
          for (const result of results) {
            if (result.status === "rejected")
              report_state_error(result.reason, {
                source: "state-recovery",
                context: { reason: "project_relocation" },
              });
          }
        }
        throw error;
      }
    },
    [
      registry,
      notify,
      apply_settings_snapshot,
      refresh_projects,
      refresh_settings,
      report_state_error,
    ],
  );

  const rename_project = useCallback(
    async (target: ProjectRenameTarget, new_name: string): Promise<void> => {
      const request = api_fetch<SettingsSnapshotPayload>("/api/session/project/rename", {
        ...target,
        new_name,
      });
      if (!("projectId" in target)) {
        apply_settings_snapshot(await request);
        return;
      }
      await commit_project_relocation(target.projectId, request);
    },
    [apply_settings_snapshot, commit_project_relocation],
  );

  /** 临时工程转正返回新的打开周期，供首条消息和工作台继续提交。 */
  const save_temporary_project = useCallback(
    async (args: {
      projectId: string;
      path: string;
      allow_conflict_suffix: boolean;
    }): Promise<ProjectStore> => {
      const { projectId, ...request_body } = args;
      return commit_project_relocation(
        projectId,
        api_fetch<SettingsSnapshotPayload>("/api/session/project/save-temporary", {
          projectId,
          ...request_body,
        }),
      );
    },
    [commit_project_relocation],
  );

  const apply_changes = useCallback(
    async (result: ProjectWriteResult) => {
      const changed = new Set<ProjectStore>();
      for (const event of result.changes) {
        const project = registry.get(event.projectId);
        if (
          project?.apply_event(event) &&
          event.updatedSections.some(
            (section) => section === "project" || section === "files" || section === "quality",
          )
        )
          changed.add(project);
      }
      await Promise.all([...changed].map(refresh_snapshot));
    },
    [refresh_snapshot, registry],
  );
  const commit_project_write = useProjectWriteCommitter({
    applyProjectWriteChanges: apply_changes,
    recovery,
  });

  const run_initial_load = useCallback(
    async (is_active: () => boolean) => {
      try {
        await Promise.all([refresh_projects(), refresh_runtime(), refresh_settings()]);
        if (is_active()) set_status("ready");
      } catch (error) {
        if (!is_active()) return;
        report_state_error(error, {
          source: "state-recovery",
          context: { stage: "load_initial_state" },
        });
        set_status("error");
      }
    },
    [refresh_projects, refresh_runtime, refresh_settings, report_state_error],
  );

  const load_initial_state = useCallback(async () => {
    const token = ++initial_request.current;
    set_status("loading");
    await run_initial_load(() => token === initial_request.current);
  }, [run_initial_load]);

  useEffect(() => {
    let cancelled = false;
    const token = ++initial_request.current;
    void run_initial_load(() => !cancelled && token === initial_request.current);
    return () => {
      cancelled = true;
    };
  }, [run_initial_load]);

  const report_stream_error = useEffectEvent((error: unknown) =>
    report_state_error(error, { source: "sse" }),
  );
  const catalog = useEffectEvent((payload: unknown) => {
    if (apply_model_catalog_revision(payload))
      push_toast(
        "success",
        create_text_resolver(resolve_app_locale(settings.app_language))(
          "app.model.catalog_updated",
        ),
      );
  });

  useEffect(() => {
    let opened = false;
    const dispatch =
      (apply: (payload: Record<string, unknown>) => void | Promise<void>) =>
      (payload: Record<string, unknown>) => {
        void Promise.resolve()
          .then(() => apply(payload))
          .catch(report_stream_error);
      };
    const unsubscribe = subscribe_desktop_events({
      onOpen: () => {
        void api_get("/api/models/catalog/snapshot")
          .then((payload) => catalog(payload))
          .catch(report_stream_error);
        void api_fetch<{ snapshot: ChatGPTAuthSnapshot }>("/api/models/auth/snapshot", {})
          .then(({ snapshot }) => apply_model_auth_snapshot(snapshot))
          .catch(report_stream_error);
        void api_fetch<{ snapshot: AntigravityAuthSnapshot }>("/api/models/antigravity/check")
          .then(({ snapshot }) => apply_antigravity_auth_snapshot(snapshot))
          .catch(report_stream_error);
        if (opened)
          void Promise.all([refresh_projects(), refresh_runtime(), refresh_settings()])
            .then(([projects]) => Promise.all(projects.map(refresh_manifest)))
            .catch(report_stream_error);
        opened = true;
      },
      events: {
        [PROJECT_CHANGE_EVENT_TOPIC]: dispatch(async (payload) => {
          const event = normalize_project_change_event(payload);
          if (event) await apply_changes({ accepted: true, changes: [event] });
          else if (typeof payload.projectId === "string") {
            const project = registry.get(payload.projectId);
            if (project) await refresh_manifest(project);
          }
        }),
        "batch_task.snapshot_changed": dispatch(async (payload) => {
          if (typeof payload.projectId !== "string") return; // 缺少工程身份时由下一帧或重连补读恢复。
          const project = registry.get(payload.projectId);
          if (project === undefined) return;
          try {
            project.update_task(payload);
          } catch (error) {
            report_stream_error(error);
            await refresh_tasks(project);
          }
        }),
        "settings.changed": dispatch((payload) => {
          if (is_json_record(payload.settings))
            apply_settings_snapshot(payload as SettingsSnapshotPayload);
          else return refresh_settings().then(() => {});
        }),
        [RUNTIME_ACTIVITY_EVENT_TOPIC]: dispatch((payload) =>
          runtime.applySnapshot(payload.runtime),
        ),
        [ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC]: dispatch((payload) => {
          if (is_json_record(payload.snapshot))
            apply_antigravity_auth_snapshot(payload.snapshot as AntigravityAuthSnapshot);
        }),
        [MODEL_AUTH_CHANGED_EVENT_TOPIC]: dispatch((payload) => {
          if (is_json_record(payload.snapshot))
            apply_model_auth_snapshot(payload.snapshot as ChatGPTAuthSnapshot);
        }),
        [MODEL_CATALOG_UPDATED_EVENT_TOPIC]: dispatch((payload) => catalog(payload)),
      },
    });
    return unsubscribe;
  }, [
    apply_changes,
    apply_settings_snapshot,
    refresh_manifest,
    refresh_projects,
    refresh_runtime,
    refresh_settings,
    refresh_tasks,
    registry,
    runtime,
  ]);

  const update_app_language = useCallback(
    async (language: AppLanguage) => {
      set_language_updating(true);
      try {
        const result = await api_fetch<SettingsSnapshotPayload>("/api/settings/update", {
          app_language: language,
        });
        return apply_settings_snapshot(result);
      } finally {
        set_language_updating(false);
      }
    },
    [apply_settings_snapshot],
  );

  const stores = useMemo(() => ({ ...(store ?? empty), runtime }), [store, empty, runtime]);
  const state = useMemo<DesktopStateContextValue>(
    () => ({
      initial_state_status: status,
      default_project_failed,
      load_initial_state,
      settings_snapshot: settings,
      project_snapshot,
      project_session_status: store ? "ready" : "idle",
      is_app_language_updating: language_updating,
      apply_settings_snapshot,
      refresh_project_snapshot,
      refresh_project_state,
      commit_project_write,
      update_app_language,
      refresh_settings,
      refresh_runtime,
      open_projects,
      active_project: store,
      select_project,
      apply_project_load,
      rename_project,
      save_temporary_project,
      refresh_projects,
    }),
    [
      status,
      default_project_failed,
      load_initial_state,
      settings,
      project_snapshot,
      store,
      language_updating,
      apply_settings_snapshot,
      refresh_project_snapshot,
      refresh_project_state,
      commit_project_write,
      update_app_language,
      refresh_settings,
      refresh_runtime,
      open_projects,
      select_project,
      apply_project_load,
      rename_project,
      save_temporary_project,
      refresh_projects,
    ],
  );
  return (
    <DesktopStateStoresContext.Provider value={stores}>
      <DesktopStateContext.Provider value={state}>{children}</DesktopStateContext.Provider>
    </DesktopStateStoresContext.Provider>
  );
}
