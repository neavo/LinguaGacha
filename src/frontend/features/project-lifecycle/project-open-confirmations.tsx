import { useEffect, useEffectEvent, useState, type JSX } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { render_rich_text } from "@frontend/app/locale/rich-text";
import { AppActionDialog, AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import { ProjectPreviewSummary } from "./project-preview";
import type { useProjectOpenFlow } from "./use-project-open-flow";
import { useProjectPreview } from "./use-project-preview";
import "./project-lifecycle.css";

/** 工程打开的预览、版本与缺失确认统一由常驻流程持有。 */
export function ProjectOpenConfirmations(props: {
  flow: ReturnType<typeof useProjectOpenFlow>;
  busy: boolean;
  on_confirm: () => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const { flow, busy, on_confirm } = props;
  const { confirmation, cancel_confirmation } = flow;
  const preview = useProjectPreview(confirmation?.kind === "preview" ? confirmation.path : null);

  // 同一次失败只反馈一次，语言和会话状态变化不重复通知。
  const report_failure = useEffectEvent((error: unknown) => {
    if (confirmation?.kind === "preview") flow.handle_load_error(confirmation, error);
  });
  useEffect(() => {
    if (preview.status === "failed") report_failure(preview.error);
  }, [preview]);

  // 关闭时业务目标立即清空，弹窗只保留退场动画所需的版本文案。
  const [version, set_version] = useState<string | null>(null);
  if (confirmation?.kind === "newer_version" && version !== confirmation.target_app_version)
    set_version(confirmation.target_app_version);
  if (confirmation?.kind === "missing_recent" && version !== null) set_version(null);

  if (confirmation?.kind === "preview") {
    return (
      <AppActionDialog
        open
        contentClassName="project-lifecycle"
        description={<span className="break-all">{confirmation.path}</span>}
        details={
          preview.status === "failed" ? (
            <p>{t("app.feedback.load_failed")}</p>
          ) : (
            <ProjectPreviewSummary preview={preview.status === "ready" ? preview.preview : null} />
          )
        }
        primaryAction={{
          label: t("app.action.open"),
          disabled: preview.status !== "ready" || busy,
          onSelect: on_confirm,
        }}
        onClose={cancel_confirmation}
      />
    );
  }

  return (
    <AppConfirmDialog
      open={confirmation !== null}
      submitting={busy}
      confirmDelay={confirmation?.kind === "newer_version"}
      description={
        version !== null
          ? render_rich_text(
              t("project.open.newer_app_version_description", {
                VERSION: version,
              }),
              {
                emphasis: (children) => (
                  <span className="project-lifecycle__version-emphasis font-medium">
                    {children}
                  </span>
                ),
              },
            )
          : t("project.open.missing_file_description")
      }
      onConfirm={on_confirm}
      onClose={cancel_confirmation}
    />
  );
}
