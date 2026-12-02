import { type JSX, useState } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { project_asset_extension } from "@shared/project/project-asset-paths";
import { is_portable_file_name } from "@shared/utils/file-name";

type WorkbenchRenameDialogProps = {
  file_path: string;
  submitting: boolean;
  on_submit: (new_file_path: string) => void;
  on_close: () => void;
};

/** 改名弹窗只编辑文件名主干。目标占用由写入入口检查。 */
export function WorkbenchRenameDialog(props: WorkbenchRenameDialogProps): JSX.Element {
  const { t } = useI18n();
  const file_path = props.file_path.replaceAll("\\", "/"); // 旧工程可能用反斜线保存目录。
  const extension = project_asset_extension(file_path);
  const basename_start = file_path.lastIndexOf("/") + 1;
  const original_stem = file_path.slice(basename_start, file_path.length - extension.length);
  const [stem, set_stem] = useState(original_stem);
  const title = t("workbench_page.action.rename");

  const trimmed = stem.trim();
  const validation = useFieldValidation(() =>
    !trimmed
      ? t("app.feedback.name_required")
      : !is_portable_file_name(trimmed) ||
          project_asset_extension(trimmed + extension) !== extension
        ? t("app.feedback.invalid_file_name")
        : null,
  );
  /** 保留目录和扩展名，只提交用户编辑的主干。 */
  function submit(): void {
    if (trimmed && (stem === original_stem || trimmed === original_stem)) return props.on_close();
    if (!validation.accept()) return;
    props.on_submit(file_path.slice(0, basename_start) + trimmed + extension);
  }

  return (
    <AppPageDialog
      open
      size="sm"
      submitting={props.submitting}
      onClose={props.on_close}
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        onSelect: submit,
      }}
    >
      <ValidatedInput
        {...validation.input}
        suffix={extension}
        autoFocus
        aria-label={title}
        value={stem}
        disabled={props.submitting}
        onFocus={(event) => event.target.select()}
        onChange={(event) => set_stem(event.target.value)}
      />
    </AppPageDialog>
  );
}
