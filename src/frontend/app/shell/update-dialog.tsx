import { lazy, Suspense, type JSX } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  is_update_dialog_open,
  is_update_dialog_submitting,
  read_update_release,
  resolve_update_action_label,
  type UpdateDialogState,
} from "@frontend/app/app-shell-state";
import { AppActionDialog } from "@frontend/widgets/app-alert-dialog";
const ReleaseNotes = lazy(() =>
  import("./release-notes").then((notes) => ({ default: notes.ReleaseNotes })),
);
/** 更新状态由应用壳持有，弹窗负责展示和转发动作。 */
export function UpdateDialog(props: {
  state: UpdateDialogState;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const open = is_update_dialog_open(props.state);
  const release = read_update_release(props.state);
  const label = resolve_update_action_label(props.state, t);
  return (
    <AppActionDialog
      open={open}
      description={null}
      details={
        open && release?.release_notes ? (
          <Suspense fallback={release.release_notes}>
            <ReleaseNotes text={release.release_notes} releaseUrl={release.release_url} />
          </Suspense>
        ) : undefined
      }
      contentClassName="sm:max-w-[720px]"
      submitting={is_update_dialog_submitting(props.state)}
      submittingLabel={label}
      submittingIcon={props.state.phase === "launching"}
      primaryAction={{ label, onSelect: props.onConfirm }}
      onClose={props.onClose}
    />
  );
}
