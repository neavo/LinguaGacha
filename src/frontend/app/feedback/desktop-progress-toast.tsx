import { type JSX, useSyncExternalStore } from "react";
import { ProgressToastRing } from "@frontend/widgets/progress-toast-ring/progress-toast-ring";
import { read_progress_toast, subscribe_progress_toast } from "./desktop-toast";

/** 进度胶囊与模态输入遮罩直接投影同一任务快照，独立于顶部普通通知队列。 */
export function DesktopProgressToast(): JSX.Element | null {
  const progress = useSyncExternalStore(subscribe_progress_toast, read_progress_toast);
  if (progress === null) return null;

  const is_modal = progress.presentation === "modal";
  const visible = progress.shown_at !== null;

  return (
    <>
      {is_modal ? (
        <div className="cn-progress-toast-modal-layer" data-visible={visible} aria-hidden="true" />
      ) : null}
      {visible ? (
        <div
          role="status"
          aria-live="polite"
          className={`cn-progress-toast${is_modal ? " cn-progress-toast--modal" : ""}`}
        >
          <span className="cn-toast__icon">
            <ProgressToastRing progress_percent={progress.progress_percent} />
          </span>
          <span className="cn-toast__title">{progress.message}</span>
        </div>
      ) : null}
    </>
  );
}
