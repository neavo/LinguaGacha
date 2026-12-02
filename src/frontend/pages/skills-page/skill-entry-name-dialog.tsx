import { type JSX, useState } from "react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { AppPageDialog } from "@frontend/widgets/app-page-dialog";
import { is_portable_file_name } from "@shared/utils/file-name";

type Props = {
  operation: "create_file" | "create_directory" | "rename";
  initial_name: string;
  busy: boolean;
  readonly: boolean;
  on_submit: (name: string) => Promise<boolean>;
  on_close: () => void;
};

/** 名称弹窗持有输入草稿，父组件负责目标路径和文件命令。 */
export function SkillEntryNameDialog(props: Props): JSX.Element {
  const { t } = useI18n();
  const [name, set_name] = useState(props.initial_name);
  const trimmed_name = name.trim();
  const validation = useFieldValidation(() =>
    !trimmed_name
      ? t("app.feedback.name_required")
      : !is_portable_file_name(trimmed_name)
        ? t("app.feedback.invalid_file_name")
        : null,
  );
  const disabled = props.busy || props.readonly;
  const title = t(`knowledge_page.editor.${props.operation}`);
  /** 校验名称并补全文件后缀，命令成功后关闭弹窗。 */
  async function submit(): Promise<void> {
    // 在补后缀之前拒绝路径与末尾点，避免将非法输入变成另一个合法名称。
    if (!validation.accept()) return;
    const final_name =
      props.operation === "create_file" && !trimmed_name.includes(".")
        ? `${trimmed_name}.md`
        : trimmed_name;
    if (await props.on_submit(final_name)) props.on_close();
  }
  return (
    <AppPageDialog
      open
      size="sm"
      submitting={props.busy}
      onClose={props.on_close}
      primaryAction={{
        label: t("app.action.confirm"),
        shortcut: "submit",
        disabled: props.readonly,
        onSelect: submit,
      }}
    >
      <ValidatedInput
        {...validation.input}
        autoFocus
        aria-label={title}
        placeholder={title}
        value={name}
        disabled={disabled}
        onFocus={(event) => event.target.select()}
        onChange={(event) => set_name(event.target.value)}
      />
    </AppPageDialog>
  );
}
