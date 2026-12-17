import { useState } from "react";
import { api_fetch, DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { useI18n } from "@frontend/app/locale/locale-context";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useDesktopState, useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { usePageLeave } from "@frontend/app/navigation/page-leave-context";
import { is_project_busy } from "@frontend/app/state/runtime-activity-store";

/** 已打开工程先完成离页保存与关闭，成功后才移除最近记录。 */
export function useProjectCloseFlow(remove_recent_project: (path: string) => Promise<void>) {
  const { t } = useI18n();
  const { open_projects, refresh_projects } = useDesktopState();
  const runtime = useRuntimeSnapshot();
  const { prepare_page_leave } = usePageLeave();
  const [target, set_target] = useState<{
    projectId: string;
    remove_path: string | undefined;
  } | null>(null);
  const can_close = (id: string): boolean => !is_project_busy(runtime.projects?.[id]);
  // 以打开列表确认目标仍处于当前打开周期，周期已结束时自动收起确认框。
  const available =
    target !== null &&
    open_projects.some((project) => project.snapshot.projectId === target.projectId);

  /** 应用会话串行提交。运行占用可在等待确认期间变化，提交时重新读取。 */
  async function confirm(): Promise<void> {
    if (target === null || !available || !can_close(target.projectId)) return;
    const { projectId, remove_path } = target;
    try {
      if (!(await prepare_page_leave({ kind: "project", projectId }))) return;
      try {
        await api_fetch("/api/session/project/close", { projectId });
      } catch (error) {
        // 后端已结束该打开周期时视作关闭生效，继续完成最近记录移除与列表对齐。
        if (!(error instanceof DesktopApiError && error.code === "project.not_loaded")) {
          throw error;
        }
      }
      set_target(null);
      if (remove_path !== undefined) await remove_recent_project(remove_path);
      await refresh_projects();
    } catch (error) {
      push_error_toast(t("project.close.failed"), error);
      if (!(error instanceof DesktopApiError && error.code === "runtime.busy")) {
        // 非忙态失败可能已发生部分卸载，补读列表对齐事实；此处补读失败不再重复弹窗。
        await refresh_projects().catch(() => {});
      }
    }
  }
  return {
    request_close: (id: string, remove_path?: string) => {
      if (can_close(id)) set_target({ projectId: id, remove_path });
    },
    dialog_props: {
      open: available,
      description: t(
        target?.remove_path === undefined
          ? "project.close.confirm"
          : "app.workspace.remove_confirm",
      ),
      confirmDisabled: !available || !can_close(target.projectId),
      onConfirm: confirm,
      onClose: () => set_target(null),
    },
  };
}
