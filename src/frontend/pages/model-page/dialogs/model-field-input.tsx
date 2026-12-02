import { type ComponentProps, useState } from "react";
import { Input } from "@frontend/shadcn/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";

type ModelFieldInputProps = Omit<
  ComponentProps<typeof Input>,
  "value" | "onChange" | "onBlur" | "onKeyDown"
> & {
  value: string;
  preview?: boolean;
  normalize: (text: string) => string;
  onCommit: (value: string) => Promise<boolean>;
};

/** 保留输入中的空格和数字中间态，提交后以服务端值回显。 */
export function ModelFieldInput({
  value,
  preview,
  normalize,
  onCommit,
  ...props
}: ModelFieldInputProps) {
  const [draft, set_draft] = useState<{ baseline: string; text: string; saving: boolean } | null>(
    null,
  );
  if (draft && draft.baseline !== value) set_draft(null);
  const text = draft?.text ?? value;
  async function commit() {
    if (!draft || draft.saving) return;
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
    <Input
      {...props}
      value={text}
      readOnly={props.readOnly || draft?.saving}
      onChange={(event) => set_draft({ baseline: value, text: event.target.value, saving: false })}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
      }}
    />
  );
  return preview ? (
    <Tooltip disabled={!text}>
      <TooltipTrigger render={input} />
      <TooltipContent side="left">{text}</TooltipContent>
    </Tooltip>
  ) : (
    input
  );
}
