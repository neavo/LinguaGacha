import { type ComponentProps, useState } from "react";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";

type ModelFieldInputProps = Omit<
  ComponentProps<"input">,
  "value" | "onChange" | "onBlur" | "onKeyDown"
> & {
  value: string;
  preview?: boolean;
  validate?: (text: string) => string | null;
  normalize: (text: string) => string;
  onCommit: (value: string) => Promise<boolean>;
};

/** 保留输入中的空格和数字中间态，提交后以服务端值回显。 */
export function ModelFieldInput({
  value,
  preview,
  normalize,
  validate,
  onCommit,
  ...props
}: ModelFieldInputProps) {
  const [draft, set_draft] = useState<{ baseline: string; text: string; saving: boolean } | null>(
    null,
  );
  if (draft && draft.baseline !== value) set_draft(null);
  const text = draft?.text ?? value;
  const validation = useFieldValidation(() =>
    draft && !props.readOnly && !props.disabled ? (validate?.(text) ?? null) : null,
  );
  /** 仅提交已修改的合法草稿，回包后恢复当前快照。 */
  async function commit() {
    if (!draft || draft.saving) return;
    if (!validation.accept(false)) return;
    const next = normalize(draft.text);
    if (props.readOnly || props.disabled || next === value) {
      set_draft(null);
      return;
    }
    const pending = { baseline: value, text: next, saving: true };
    set_draft(pending);
    await onCommit(next);
    set_draft((current) => (current === pending ? null : current)); // 旧回包不清空新快照上的草稿。
  }
  const input = (
    <ValidatedInput
      {...validation.input}
      {...props}
      value={text}
      readOnly={props.readOnly || draft?.saving}
      onPaste={(event) => {
        const field = event.currentTarget;
        if (!validate || field.readOnly || field.type !== "text") return;
        const pasted = event.clipboardData.getData("text/plain");
        if (!/[\r\n]/u.test(pasted)) return;
        // 单行控件会在 input 事件前删除换行。保留无法通过校验的原始粘贴草稿，避免提交拼错的密钥。
        const next =
          field.value.slice(0, field.selectionStart ?? 0) +
          pasted +
          field.value.slice(field.selectionEnd ?? field.value.length);
        if (validate(next)) {
          event.preventDefault();
          set_draft({ baseline: value, text: next, saving: false });
        }
      }}
      onChange={(event) => set_draft({ baseline: value, text: event.target.value, saving: false })}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (validation.accept()) event.currentTarget.blur();
      }}
    />
  );
  // 编辑时由弹窗处理 Esc，避免预览提示先吞掉关闭操作。
  return preview ? (
    <Tooltip disabled={!text || draft !== null}>
      <TooltipTrigger render={<span className="inline-flex">{input}</span>} />
      <TooltipContent side="left">{text}</TooltipContent>
    </Tooltip>
  ) : (
    input
  );
}
