import { type Ref, useRef, useState } from "react";

export type FieldValidationInput = {
  ref: Ref<HTMLInputElement>;
  reveal: number;
  error_message: string | null;
};

/** 首次提交后才展示错误。草稿恢复合法时结束本轮提示。 */
export function useFieldValidation(validate: () => string | null) {
  const ref = useRef<HTMLInputElement>(null);
  const [reveal, set_reveal] = useState(0);
  const error_message = reveal ? validate() : null;
  if (!error_message && reveal) set_reveal(0);
  // 显式提交时定位字段，失焦保存时允许焦点继续移向下一项。
  function accept(focus = true): boolean {
    if (!(reveal ? error_message : validate())) return true;
    if (focus) ref.current?.focus();
    set_reveal((count) => count + 1);
    return false;
  }
  return { accept, input: { ref, reveal, error_message } };
}
