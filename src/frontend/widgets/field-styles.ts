/** 表单输入与选择基元共用的外框、承载面与过渡样式。 */
export const FIELD_SURFACE_CLASS =
  "rounded-lg border border-input bg-popover transition-colors outline-none";

/** 表单控件共用的字号、前景与焦点/禁用/无效态样式，供选择框与文本输入共用。 */
export const FIELD_CONTROL_CLASS = `${FIELD_SURFACE_CLASS} text-[length:var(--ui-font-size-13)] text-foreground focus-visible:border-ring disabled:cursor-not-allowed disabled:bg-control-disabled disabled:text-control-disabled-foreground disabled:placeholder:text-control-disabled-foreground aria-invalid:border-destructive aria-invalid:bg-destructive/5`;

/** 文本输入基元共用的选区、只读态与禁用指针穿透（保留外层 Tooltip 悬停触发）。 */
export const TEXT_FIELD_CLASS = `${FIELD_CONTROL_CLASS} select-text placeholder:text-muted-foreground read-only:cursor-text read-only:bg-control-disabled read-only:text-control-disabled-foreground disabled:pointer-events-none`;
