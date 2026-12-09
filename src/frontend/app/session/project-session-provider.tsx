import {
  type JSX,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import { useDesktopState, useProjectChangeSignal } from "@frontend/app/state/use-desktop-state";
import { useProjectFetch } from "@frontend/app/state/use-project-fetch";
import { BatchTaskDetailSheet } from "@frontend/features/batch-task/batch-task-detail-sheet";
import { TranslationExportDialog } from "@frontend/features/translation-export/translation-export-dialog";
import { useTranslationExportFlow } from "@frontend/features/translation-export/use-translation-export-flow";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import type { ProjectDataSection } from "@shared/project-event";
import type {
  ProjectTranslationStats,
  ProjectTranslationStatsResponse,
} from "@shared/project-translation-stats";
import { BatchTaskRecoveryToast } from "./batch-task/batch-task-recovery-toast";
import { BatchTaskSessionContext } from "./batch-task/batch-task-session-context";
import { type BatchTask, useBatchTask } from "./batch-task/use-batch-task";
import { ProjectTranslationStatsContext } from "./project-translation-stats-context";
import { TranslationExportContext } from "./translation-export/translation-export-context";

const STATS_SECTIONS: readonly ProjectDataSection[] = ["project", "items"];

/** 将翻译任务动作收口为确认框可见文案。 */
function resolve_translation_task_confirm_description(
  state: BatchTask["task_confirm_state"],
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (state === null) return "";
  return state.kind === "reset-all"
    ? t("batch_translation.confirm.reset_all_description")
    : t("batch_translation.confirm.stop_description");
}

/** 工程会话独占统计查询；结果写入当前 ProjectStore 并在关联分区变更时串行补读。 */
function useProjectTranslationStatsSync(): ProjectTranslationStats | null {
  const api_fetch = useProjectFetch();
  const { project_snapshot, project_session_status, active_project } = useDesktopState();
  const change_seq = resolveProjectChangeSeqForSections(useProjectChangeSignal(), STATS_SECTIONS);
  const { t } = useI18n();

  const ready = project_snapshot.loaded && project_session_status === "ready";
  const project_path = project_snapshot.path;
  const [snapshot, set_snapshot] = useState<{
    project: typeof active_project;
    path: string;
    stats: ProjectTranslationStats;
  } | null>(null);
  const refresh_ref = useRef<(() => void) | null>(null);
  const consumed_seq = useRef(change_seq);

  if (!ready && snapshot !== null) {
    set_snapshot(null);
  }

  const report_error = useEffectEvent((error: unknown, retry: () => void): void => {
    push_error_toast(t("batch_translation.feedback.stats_refresh_failed"), error, {
      action: { label: t("app.action.retry"), onClick: retry },
    });
  });

  useLayoutEffect(() => {
    if (!ready) return;
    // 每次工程加载拥有独立请求闭包，关闭、切换和同路径重载都会使旧回包及重试失效。
    let disposed = false;
    let running = false;
    let requested = false;
    async function read(): Promise<void> {
      running = true;
      do {
        requested = false;
        try {
          const result = await api_fetch<ProjectTranslationStatsResponse>(
            "/api/project/translation-stats",
            {},
          );
          if (!disposed && !requested && result.projectPath === project_path) {
            if (active_project) active_project.translationStats = result.stats;
            set_snapshot({ project: active_project, path: project_path, stats: result.stats });
          }
        } catch (error) {
          if (!disposed && !requested) report_error(error, refresh);
        }
      } while (!disposed && requested);
      running = false;
    }
    function refresh(): void {
      if (disposed) return;
      requested = true;
      if (!running) void read();
    }
    refresh_ref.current = refresh;
    if (!active_project?.translationStats) refresh();
    return () => {
      disposed = true;
      refresh_ref.current = null;
    };
  }, [active_project, api_fetch, ready, project_path]);

  useEffect(() => {
    if (consumed_seq.current === change_seq) return;
    consumed_seq.current = change_seq;
    refresh_ref.current?.();
  }, [change_seq]);

  if (!ready) return null;
  if (snapshot !== null && snapshot.project === active_project && snapshot.path === project_path) {
    return snapshot.stats;
  }
  return active_project?.translationStats ?? null;
}

/** 工程级批量任务详情与危险动作确认共用同一浮层层级。 */
function BatchTaskDialogsLayer({ batch_task }: { batch_task: BatchTask }): JSX.Element {
  const { t } = useI18n();
  const { summary, metrics } = batch_task;
  return (
    <>
      <BatchTaskDetailSheet
        open={batch_task.task_detail_sheet_open}
        summary={summary}
        metrics={metrics}
        waveform_history={batch_task.task_waveform_history}
        on_close={batch_task.close_task_detail_sheet}
        on_request_stop_confirmation={() => batch_task.request_task_action_confirmation("stop")}
      />
      {/* 重置会批量清空译文，需要倒计时防误触，其它任务动作保持即时确认。 */}
      <AppConfirmDialog
        open={batch_task.task_confirm_state !== null}
        description={resolve_translation_task_confirm_description(batch_task.task_confirm_state, t)}
        submitting={batch_task.task_confirm_state?.submitting ?? false}
        confirmDelay={batch_task.task_confirm_state?.kind === "reset-all"}
        onConfirm={batch_task.confirm_task_action}
        onClose={batch_task.close_task_action_confirmation}
      />
    </>
  );
}

/** 统一装配当前工程工作区的翻译统计、成果导出与批量任务会话及浮层。 */
export function ProjectSessionProvider(props: { children: ReactNode }): JSX.Element {
  const stats = useProjectTranslationStatsSync();
  const translation_export = useTranslationExportFlow();
  const batch_task = useBatchTask({ onRequestExport: translation_export.request_export });

  return (
    <TranslationExportContext.Provider value={translation_export}>
      <ProjectTranslationStatsContext.Provider value={stats}>
        <BatchTaskSessionContext.Provider value={batch_task}>
          {props.children}
          <TranslationExportDialog {...translation_export} />
          <BatchTaskRecoveryToast />
          <BatchTaskDialogsLayer batch_task={batch_task} />
        </BatchTaskSessionContext.Provider>
      </ProjectTranslationStatsContext.Provider>
    </TranslationExportContext.Provider>
  );
}
