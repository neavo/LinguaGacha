import { ProjectWorkspace } from "./shell/project-workspace";
import type { ProjectStore } from "./state/project-store-registry";
import { ProjectLifecycleProvider } from "@frontend/app/session/project-lifecycle/project-lifecycle-provider";
import { useProjectLifecycle } from "@frontend/app/session/project-lifecycle/project-lifecycle-context";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { PageLeaveProvider } from "@frontend/app/navigation/page-leave-provider";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { ProjectScopeContext } from "@frontend/app/navigation/project-scope-context";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { AppButton } from "@frontend/widgets/app-button";
import {
  type JSX,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

import { GLOBAL_ROUTE_IDS, NAVIGATION_GROUPS } from "@frontend/app/navigation/schema";
import { SCREEN_REGISTRY } from "@frontend/app/navigation/screen-registry";
import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import { DesktopStateProvider } from "@frontend/app/state/desktop-state-provider";
import { OpenProjectAttention } from "@frontend/app/feedback/agent-attention";
import { ProjectSessionProvider } from "@frontend/app/session/project-session-provider";
import { api_get, open_external_url } from "@frontend/app/desktop/desktop-api";
import {
  has_antigravity_in_selection,
  sync_antigravity_slot_selected,
  useAntigravityAuthSnapshot,
  useAntigravitySlotSelected,
} from "@frontend/app/state/model-auth-store";
import type { ModelSelectionSnapshot } from "@shared/model-selection";
import { GITHUB_REPOSITORY_URL } from "@shared/update/release-update";
import {
  summarize_project_state_for_diagnostics,
  summarize_task_snapshot_for_diagnostics,
} from "@frontend/app/state/desktop-diagnostics";
import { update_renderer_diagnostics_context } from "@frontend/app/diagnostics/renderer-error-reporter";
import { useDesktopState, useBatchTaskSnapshot } from "@frontend/app/state/use-desktop-state";
import { DesktopProgressToast } from "@frontend/app/feedback/desktop-progress-toast";
import "@frontend/app/shell/app-shell.css";
import type { AgentInputRequest, RouteId } from "@frontend/app/navigation/types";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { useI18n } from "@frontend/app/locale/locale-context";
import { UpdateDialog } from "@frontend/app/shell/update-dialog";
import { AppSidebar } from "@frontend/app/shell/app-sidebar";
import { AppTitlebar } from "@frontend/app/shell/app-titlebar";
import { AppActionDialog } from "@frontend/widgets/app-alert-dialog";
import { read_update_release, type UpdateDialogState } from "@frontend/app/app-shell-state";
import type {
  DesktopUpdateDownloadProgress,
  DesktopUpdateDownloadResult,
  DesktopUpdateInfo,
} from "@gui/bridge-types";
import { resolve_app_locale, type AppLanguage } from "@domain/app-language";
import { WindowVisualProviders } from "@frontend/app/appearance/window-visual-providers";
import { FilePlus, FolderOpen, PackageOpen } from "lucide-react";

const GET_DEFAULT_PROJECT_ROUTE = (): RouteId => "agent";
const NOOP_SUBSCRIBE = () => () => {};

/** 等当前提交完成一帧绘制并进入下一帧后执行，避免原生窗口显隐抓到未更新的旧画面。 */
function schedule_after_paint(callback: () => void): () => void {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(callback);
  });
  return () => cancelAnimationFrame(frame);
}

/** 编排主窗口导航、关闭与工作区挂载。 */
function AppContent(): JSX.Element {
  const { prepare_page_leave } = usePageLeave();
  const {
    initial_state_status,
    default_project_failed,
    load_initial_state,
    is_app_language_updating,
    project_snapshot,
    project_session_status,
    settings_snapshot,
    update_app_language,
    active_project,
    select_project,
  } = useDesktopState();

  const { t } = useI18n();
  const shell_info = window.desktopApp.shell;
  // 主窗口持有路由，页面通过共享导航入口提交跳转。
  const [global_route, set_global_route] = useState<RouteId | null>(null);
  const project_route = useSyncExternalStore(
    active_project?.subscribe_route ?? NOOP_SUBSCRIBE,
    active_project?.get_active_route ?? GET_DEFAULT_PROJECT_ROUTE,
  );
  const selected_route = global_route ?? project_route;
  // 请求只交给指定工程或无工程草稿，离开目标流程时清除。
  const [pending_agent_input, set_pending_agent_input] = useState<{
    projectId: string | null;
    request: AgentInputRequest;
  } | null>(null);
  const active_project_id = active_project?.snapshot.projectId;
  const agent_input_request =
    pending_agent_input !== null && pending_agent_input.projectId === (active_project_id ?? null)
      ? pending_agent_input.request
      : null;
  const [update_dialog_state, set_update_dialog_state] = useState<UpdateDialogState>({
    phase: "idle",
  });
  const [close_confirm_open, set_close_confirm_open] = useState<boolean>(false);
  const [close_confirm_submitting, set_close_confirm_submitting] = useState<boolean>(false);
  const log_badge_project_path_ref = useRef<string | null>(null);
  const [log_badge_visible, set_log_badge_visible] = useState<boolean>(false);
  const active_screen = SCREEN_REGISTRY[selected_route];
  const ScreenComponent = active_screen.component;
  const app_title = t("app.metadata.app_name");
  const update_release = read_update_release(update_dialog_state);
  const update_release_url = update_release?.release_url ?? null;

  const ready_sent = useRef(false);
  const pending_minimize_ref = useRef(false); // 标记关闭确认框退场后需要隐藏到托盘
  const cancel_minimize_frame_ref = useRef<(() => void) | null>(null); // 取消等待干净帧的挂起回调

  /** 取消尚未执行的托盘隐藏，避免重新打开关闭确认框后误藏窗口。 */
  function cancel_pending_minimize(): void {
    pending_minimize_ref.current = false;
    cancel_minimize_frame_ref.current?.();
    cancel_minimize_frame_ref.current = null;
  }

  useEffect(() => {
    if (
      ready_sent.current ||
      initial_state_status === "loading" ||
      (initial_state_status === "ready" && !active_project && !default_project_failed)
    )
      return;
    return schedule_after_paint(() => {
      ready_sent.current = true;
      window.desktopApp.rendererReady();
    });
  }, [initial_state_status, default_project_failed, active_project]);

  useEffect(() => {
    let is_disposed = false;

    void window.desktopApp.checkUpdate().then((release_update) => {
      if (!is_disposed && release_update !== null) {
        set_update_dialog_state({
          phase: "confirming",
          release: release_update,
        });
      }
    });

    return () => {
      is_disposed = true;
    };
  }, []);

  useEffect(() => {
    document.title = app_title;
  }, [app_title]);

  useEffect(() => {
    const dispose = window.desktopApp.onWindowCloseRequest(() => {
      cancel_pending_minimize();
      set_close_confirm_open(true);
    });
    return () => {
      dispose();
      cancel_pending_minimize();
    };
  }, []);

  /** 工程内导航沿用发起时的工程身份，离页保存成功后提交。 */
  function handle_select_route(route_id: RouteId, request?: AgentInputRequest): void {
    const is_global = GLOBAL_ROUTE_IDS.has(route_id);
    void (async () => {
      if (route_id !== selected_route && !(await prepare_page_leave(view_scope()))) return;
      if (is_global) {
        set_global_route(route_id);
        set_pending_agent_input(null);
      } else {
        active_project?.select_route(route_id);
        set_global_route(null);
        set_pending_agent_input(
          request && (active_project || route_id === "agent")
            ? { projectId: active_project_id ?? null, request }
            : null,
        );
      }
    })().catch((error: unknown) => push_error_toast(t("app.feedback.update_failed"), error));
  }

  /** 重选当前工程时直接回到工作区，离开其他页面时先保存。 */
  async function select_open_project(project: ProjectStore): Promise<void> {
    if (
      (active_project !== project || global_route !== null) &&
      !(await prepare_page_leave(view_scope()))
    )
      return;
    show_project(project.snapshot.projectId);
  }

  /** 预填随前台工程切换一起提交，只交给本次打开的工程。 */
  function show_project(projectId: string, request?: AgentInputRequest): void {
    select_project(projectId);
    set_global_route(null);
    set_pending_agent_input(request ? { projectId, request } : null);
  }

  function view_scope() {
    return global_route !== null || !active_project
      ? { kind: "global" as const }
      : { kind: "project" as const, projectId: active_project.snapshot.projectId };
  }

  useEffect(() => {
    if (!project_snapshot.loaded) {
      log_badge_project_path_ref.current = null;
      set_log_badge_visible(false);
      return;
    }

    const project_path = project_snapshot.path.trim();
    if (project_path === "" || project_session_status !== "ready") {
      return;
    }

    if (log_badge_project_path_ref.current === project_path) {
      return;
    }

    log_badge_project_path_ref.current = project_path;
    set_log_badge_visible(true);
  }, [project_snapshot.loaded, project_snapshot.path, project_session_status]);

  /** 通过宿主打开日志窗口并消费当前项目的日志提示。 */
  function handle_open_logs(): void {
    set_log_badge_visible(false);
    void window.desktopApp.openLogWindow().catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /** 将语言选择提交给共享设置入口。 */
  function handle_select_app_language(language: AppLanguage): void {
    void update_app_language(language).catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /**
   * 关闭更新弹窗时保留已发现版本，便于用户稍后从侧栏重新打开。
   */
  function close_update_dialog(): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase === "confirming") {
        return {
          phase: "available",
          release: current_state.release,
          zip_path: null,
        };
      }
      if (current_state.phase === "ready_to_restart") {
        return {
          phase: "available",
          release: current_state.release,
          zip_path: current_state.zip_path,
        };
      }

      return current_state;
    });
  }

  /**
   * 从侧栏状态入口重新打开更新弹窗，已下载完成时直接进入重启确认。
   */
  function reopen_update_dialog(): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase !== "available") {
        return current_state;
      }
      if (current_state.zip_path !== null) {
        return {
          phase: "ready_to_restart",
          release: current_state.release,
          zip_path: current_state.zip_path,
        };
      }

      return {
        phase: "confirming",
        release: current_state.release,
      };
    });
  }

  /**
   * 只在下载阶段接收进度，避免迟到 IPC 事件覆盖其它状态。
   */
  function handle_update_download_progress(progress: DesktopUpdateDownloadProgress): void {
    set_update_dialog_state((current_state) => {
      if (current_state.phase !== "downloading") {
        return current_state;
      }

      return {
        ...current_state,
        progress_percent: progress.progress_percent,
      };
    });
  }

  /**
   * 编排更新下载与重启确认，离页保存成功后才交给宿主收尾。
   */
  async function handle_confirm_update_dialog(): Promise<void> {
    if (update_dialog_state.phase === "confirming") {
      const release = update_dialog_state.release;
      set_update_dialog_state({
        phase: "downloading",
        release,
        progress_percent: 0,
      });
      try {
        const result = await window.desktopApp.downloadUpdate(
          { latest_version: release.latest_version },
          handle_update_download_progress,
        );
        handle_update_download_result(release, result);
      } catch (error) {
        set_update_dialog_state({
          phase: "confirming",
          release,
        });
        push_error_toast(t("app.feedback.update_failed"), error);
      }
      return;
    }

    if (update_dialog_state.phase !== "ready_to_restart") {
      return;
    }

    const release = update_dialog_state.release;
    const zip_path = update_dialog_state.zip_path;
    set_update_dialog_state({
      phase: "launching",
      release,
      zip_path,
    });
    try {
      if (!(await prepare_page_leave())) {
        set_update_dialog_state({ phase: "ready_to_restart", release, zip_path });
        return;
      }
      await window.desktopApp.launchUpdate({
        latest_version: release.latest_version,
        zip_path,
      });
    } catch (error) {
      set_update_dialog_state({
        phase: "ready_to_restart",
        release,
        zip_path,
      });
      push_error_toast(t("app.feedback.update_failed"), error);
    }
  }

  /**
   * 把 main 返回的下载结果转换为 renderer 弹窗状态或发布页回退。
   */
  function handle_update_download_result(
    release: DesktopUpdateInfo,
    result: DesktopUpdateDownloadResult,
  ): void {
    if (result.status === "fallback_to_release_page") {
      set_update_dialog_state({
        phase: "available",
        release,
        zip_path: null,
      });
      void open_external_url(result.release_url).catch((error: unknown) => {
        push_error_toast(t("app.feedback.update_failed"), error);
      });
      return;
    }

    set_update_dialog_state({
      phase: "ready_to_restart",
      release,
      zip_path: result.zip_path,
    });
  }

  /** 侧栏入口根据版本状态打开更新流程或项目主页。 */
  function handle_profile_action(): void {
    if (update_release !== null) {
      reopen_update_dialog();
      return;
    }

    void open_external_url(GITHUB_REPOSITORY_URL).catch((error: unknown) => {
      push_error_toast(t("app.feedback.update_failed"), error);
    });
  }

  /** 确认退出先收束当前编辑，再调用宿主关闭。 */
  async function handle_confirm_window_close(): Promise<void> {
    set_close_confirm_submitting(true);
    try {
      if (!(await prepare_page_leave())) {
        set_close_confirm_submitting(false);
        set_close_confirm_open(false);
        return;
      }
      await window.desktopApp.quitApp();
    } catch (error) {
      set_close_confirm_submitting(false);
      push_error_toast(t("app.feedback.update_failed"), error);
    }
  }

  const quit_action = { label: t("app.action.quit"), onSelect: handle_confirm_window_close };
  const minimize_action = {
    label: t("app.action.minimize"),
    onSelect: () => {
      pending_minimize_ref.current = true;
      set_close_confirm_open(false);
    },
  };

  /** 关闭确认框彻底卸载并完成一帧绘制后再隐藏窗口，避免恢复时闪出旧帧。 */
  function handle_close_confirm_complete(open: boolean): void {
    if (open || !pending_minimize_ref.current) return;
    pending_minimize_ref.current = false;
    cancel_minimize_frame_ref.current = schedule_after_paint(() => {
      cancel_minimize_frame_ref.current = null;
      void window.desktopApp.minimizeToTray().catch((error: unknown) => {
        push_error_toast(t("app.feedback.update_failed"), error);
      });
    });
  }

  const shell = (
    <>
      <RendererDiagnosticsSync
        route={selected_route}
        project_loaded={project_snapshot.loaded}
        project_path={project_snapshot.path}
        project_session_status={project_session_status}
      />
      <div
        className="app-shell"
        style={
          {
            "--titlebar-height": `${shell_info.titleBarHeight}px`,
            "--titlebar-safe-area-start": `${shell_info.titleBarSafeAreaStart}px`,
            "--titlebar-safe-area-end": `${shell_info.titleBarSafeAreaEnd}px`,
          } as CSSProperties
        }
      >
        <AppTitlebar title={app_title} />
        <section className="shell-body">
          <AppSidebar
            groups={NAVIGATION_GROUPS}
            selected_route={selected_route}
            app_language={settings_snapshot.app_language}
            is_language_updating={is_app_language_updating}
            show_log_badge={log_badge_visible}
            profile_label_key={
              update_release_url === null ? "app.profile.status" : "app.profile.update_available"
            }
            profile_tooltip_key={
              update_release_url === null
                ? "app.profile.status_tooltip"
                : "app.profile.update_available_tooltip"
            }
            is_profile_update_available={update_release_url !== null}
            on_select_route={handle_select_route}
            on_open_logs={handle_open_logs}
            on_select_app_language={handle_select_app_language}
            on_profile_action={handle_profile_action}
            projects={
              initial_state_status === "ready"
                ? { project_view_active: global_route === null, select: select_open_project }
                : undefined
            }
          />

          <main
            className="workspace-frame"
            data-layout={global_route === null ? "edge-to-edge" : active_screen.workspace_layout}
            aria-label={t(active_screen.title_key)}
          >
            {initial_state_status === "ready" ? (
              global_route !== null ? (
                <ScreenComponent />
              ) : active_project ? (
                <ProjectScopeContext
                  key={active_project.snapshot.projectId}
                  value={{ projectId: active_project.snapshot.projectId }}
                >
                  <ProjectSessionProvider>
                    <ProjectWorkspace project={active_project} selected={selected_route} />
                  </ProjectSessionProvider>
                </ProjectScopeContext>
              ) : !default_project_failed ? (
                <AppContentState status="loading" />
              ) : (
                <EmptyWorkspaceState />
              )
            ) : initial_state_status === "error" ? (
              <AppContentState
                status="error"
                on_retry={() => {
                  void load_initial_state();
                }}
              />
            ) : (
              <AppContentState status="loading" />
            )}
          </main>
        </section>
      </div>

      <UpdateDialog
        state={update_dialog_state}
        onConfirm={handle_confirm_update_dialog}
        onClose={close_update_dialog}
      />

      {initial_state_status === "ready" && (
        <AntigravityRiskDialog
          blocked={
            update_dialog_state.phase !== "idle" && update_dialog_state.phase !== "available"
          }
        />
      )}

      <AppActionDialog
        open={close_confirm_open}
        description={t("app.close_confirm.description")}
        submitting={close_confirm_submitting}
        submittingAction={shell_info.supportsMinimizeToTray ? "secondary" : "primary"}
        primaryAction={shell_info.supportsMinimizeToTray ? minimize_action : quit_action}
        secondaryAction={shell_info.supportsMinimizeToTray ? quit_action : undefined}
        onOpenChangeComplete={handle_close_confirm_complete}
        onClose={() => {
          set_close_confirm_open(false);
        }}
      />
    </>
  );
  return (
    <AppNavigationProvider
      project_id={active_project_id}
      selected_route={selected_route}
      navigate_to_route={handle_select_route}
      agent_input_request={agent_input_request}
      clear_agent_input_request={() => set_pending_agent_input(null)}
    >
      <ProjectLifecycleProvider
        before_open={() => prepare_page_leave(view_scope())}
        show_project={show_project}
      >
        {initial_state_status === "ready" && <OpenProjectAttention />}
        {shell}
      </ProjectLifecycleProvider>
    </AppNavigationProvider>
  );
}

const ANTIGRAVITY_RISK_ACKNOWLEDGED_STORAGE_KEY = "lg-antigravity-risk-acknowledged"; // 浏览器本地一次性风险确认记录键

/** 首次同时检测到 ACP 可用且任一用途槽选中反重力时，弹不可取消的倒计时风险确认框。 */
function AntigravityRiskDialog(props: { blocked: boolean }): JSX.Element | null {
  const { t } = useI18n();
  const [acknowledged, set_acknowledged] = useState(
    () => window.localStorage.getItem(ANTIGRAVITY_RISK_ACKNOWLEDGED_STORAGE_KEY) === "1",
  ); // 浏览器本地已确认过风险则不再打扰
  const acp = useAntigravityAuthSnapshot(!acknowledged); // ACP 连接状态，已确认后退订
  const slot_selected = useAntigravitySlotSelected(!acknowledged); // 任一用途槽是否命中反重力，null 表示尚未同步

  useEffect(() => {
    if (acknowledged || acp?.status !== "connected" || slot_selected !== null) return;
    let active = true;
    // 启动页尚未挂载任何选模读取时兜底查一次当前槽位，避免漏检已绑定的反重力模型。
    void api_get<ModelSelectionSnapshot>("/api/models/selection")
      .then((snapshot) => {
        if (active) {
          sync_antigravity_slot_selected(
            has_antigravity_in_selection(snapshot.model_selection, snapshot.models),
          );
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [acknowledged, acp?.status, slot_selected]);

  if (acknowledged || props.blocked || acp?.status !== "connected" || slot_selected !== true) {
    return null;
  }

  return (
    <AppActionDialog
      open
      confirmDelay
      dismissible={false}
      description={t("app.model.antigravity_risk_notice")}
      primaryAction={{
        label: t("app.action.confirm"),
        onSelect: () => {
          window.localStorage.setItem(ANTIGRAVITY_RISK_ACKNOWLEDGED_STORAGE_KEY, "1");
          set_acknowledged(true);
        },
      }}
    />
  );
}

/** 自动创建失败时保留两个生命周期入口，不维护第二套草稿。 */
function EmptyWorkspaceState(): JSX.Element {
  const { t } = useI18n();
  const lifecycle = useProjectLifecycle();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-muted-foreground">
      <PackageOpen className="size-8" aria-hidden="true" />
      <p>{t("app.workspace.projects_empty")}</p>
      <div className="flex gap-2">
        <AppButton variant="outline" onClick={() => lifecycle.request_create()}>
          <FilePlus aria-hidden="true" />
          {t("project.create.title")}
        </AppButton>
        <AppButton variant="outline" onClick={() => lifecycle.request_open()}>
          <FolderOpen aria-hidden="true" />
          {t("project.open.title")}
        </AppButton>
      </div>
    </div>
  );
}

/** 高频 task 诊断订阅隔离在无 UI 子节点，避免任务进度刷新整棵应用壳。 */
function RendererDiagnosticsSync(props: {
  route: RouteId;
  project_loaded: boolean;
  project_path: string;
  project_session_status: "idle" | "warming" | "ready";
}): null {
  const task_snapshot = useBatchTaskSnapshot();
  const { route, project_loaded, project_path, project_session_status } = props;
  const project = useMemo(
    () =>
      summarize_project_state_for_diagnostics({
        loaded: project_loaded,
        path: project_path,
        sessionStatus: project_session_status,
      }),
    [project_loaded, project_path, project_session_status],
  ); // 批量进度高频发布，工程路径只在工程摘要变化时计算哈希。
  useEffect(() => {
    update_renderer_diagnostics_context({
      route,
      project,
      task: summarize_task_snapshot_for_diagnostics(task_snapshot),
    });
  }, [project, route, task_snapshot]);
  return null;
}

/** 设置加载后才同步原生菜单，避免用前端初始值覆盖宿主启动语言。 */
function MainWindowLocaleProvider({ children }: { children: ReactNode }): JSX.Element {
  const { settings_snapshot, initial_state_status } = useDesktopState();

  const locale = resolve_app_locale(settings_snapshot.app_language);
  useEffect(() => {
    if (initial_state_status === "ready" && window.desktopApp.shell.supportsMinimizeToTray)
      window.desktopApp.setAppLocale(locale);
  }, [initial_state_status, locale]);

  return <LocaleProvider locale={locale}>{children}</LocaleProvider>;
}

/** 装配持有项目与任务运行态的主窗口。 */
export default function MainWindowApp(): JSX.Element {
  // 只有主窗口拥有项目、任务、设置和主事件流运行态
  return (
    <DesktopStateProvider>
      <MainWindowLocaleProvider>
        <WindowVisualProviders>
          <PageLeaveProvider>
            <AppContent />
          </PageLeaveProvider>
          <DesktopProgressToast />
        </WindowVisualProviders>
      </MainWindowLocaleProvider>
    </DesktopStateProvider>
  );
}
