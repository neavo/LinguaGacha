import { type JSX, useRef, useState } from "react";

import { parse_bounded_setting_number_draft } from "@frontend/features/settings-editor/setting-number-draft";
import { ValidatedInput } from "@frontend/widgets/validated-input";
import { useFieldValidation } from "@frontend/widgets/use-field-validation";
import { SettingCardRow } from "@frontend/widgets/setting-card-row/setting-card-row";

type NumberSettingRowProps = {
  title: string;
  description: string;
  invalid_message: string;
  value: number;
  min: number;
  max: number;
  integer: boolean;
  pending: boolean;
  on_commit: (value: number) => Promise<void>;
};

/** 组件持有数字草稿，设置编辑器负责保存与失败恢复。 */
export function NumberSettingRow(props: NumberSettingRowProps): JSX.Element {
  const [draft, set_draft] = useState<{ text: string; dirty: boolean } | null>(null);
  const text = draft?.text ?? String(props.value);
  const parsed = parse_bounded_setting_number_draft(text, props.min, props.max, props.integer);
  const validation = useFieldValidation(() => (parsed === null ? props.invalid_message : null));
  const saving = useRef(false); // Enter 和随后的失焦可能发生在同一次渲染内。

  /** 仅聚焦时保留当时的值，结束编辑后恢复最新快照；非法草稿留给用户修正。 */
  async function commit(): Promise<void> {
    if (saving.current || props.pending) return;
    if (!draft?.dirty) {
      set_draft(null);
      return;
    }
    if (parsed === null) {
      validation.accept(false);
      return;
    }
    saving.current = true;
    try {
      if (parsed !== props.value) await props.on_commit(parsed);
    } finally {
      saving.current = false;
      set_draft((current) => (current === draft ? null : current));
    }
  }

  return (
    <SettingCardRow
      title={props.title}
      description={props.description}
      action={
        <div className="function-settings-page__number-field">
          <ValidatedInput
            {...validation.input}
            type="number"
            aria-label={props.title}
            min={props.min}
            max={props.max}
            step={props.integer ? 1 : "any"}
            value={text}
            disabled={props.pending}
            onChange={(event) => set_draft({ text: event.target.value, dirty: true })}
            onFocus={() => set_draft((current) => current ?? { text, dirty: false })}
            onBlur={() => void commit()}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void commit();
            }}
          />
        </div>
      }
    />
  );
}
