import * as React from "react";
import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { cn } from "@frontend/widgets/classnames";

type AppButtonVariant = "default" | "outline" | "secondary" | "ghost" | "destructive";
type AppButtonSize = "default" | "xs" | "sm" | "toolbar" | "icon" | "icon-xs" | "icon-sm";

// 全站按钮共用的基础布局、焦点描边与按压反馈。
const BUTTON_BASE_CLASS =
  "group/button inline-flex shrink-0 items-center justify-center rounded-[var(--ui-radius-button)] border border-transparent bg-clip-padding text-[length:var(--ui-font-size-13)] font-medium whitespace-nowrap transition-[color,background-color,border-color,transform] outline-none select-none focus-visible:border-ring active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

// 语义外观变体表，按操作权重区分主次与危险动作。
const BUTTON_VARIANT_CLASS: Record<AppButtonVariant, string> = {
  default: "bg-primary text-primary-foreground hover:bg-primary/90",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  secondary:
    "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
  ghost:
    "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
  destructive:
    "border-destructive/30 bg-destructive/10 text-destructive hover:border-destructive/45 hover:bg-destructive/20 focus-visible:border-destructive/50 dark:border-destructive/40 dark:bg-destructive/20 dark:hover:border-destructive/55 dark:hover:bg-destructive/30",
};

// 按钮高度、内边距与图标尺寸词表。
const BUTTON_SIZE_CLASS: Record<AppButtonSize, string> = {
  default: "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
  xs: "h-6 gap-1 px-2 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
  sm: "h-7 gap-1 px-2.5 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
  icon: "size-8",
  "icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-7",
  toolbar:
    "h-[var(--ui-toolbar-button-height)] gap-2 px-[var(--ui-toolbar-button-padding-x)] text-[length:var(--ui-font-size-12)] has-data-[icon=inline-end]:pr-[calc(var(--ui-toolbar-button-padding-x)-2px)] has-data-[icon=inline-start]:pl-[calc(var(--ui-toolbar-button-padding-x)-2px)]",
};

type AppButtonProps = ButtonPrimitive.Props & {
  variant?: AppButtonVariant;
  size?: AppButtonSize;
};

/** 统一应用按钮入口与尺寸词表，并暴露 `data-size` 供组合控件样式消费。 */
function AppButton({
  className,
  variant = "default",
  size = "default",
  ...props
}: AppButtonProps): React.JSX.Element {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(
        BUTTON_BASE_CLASS,
        BUTTON_VARIANT_CLASS[variant],
        BUTTON_SIZE_CLASS[size],
        className,
      )}
      {...props}
    />
  );
}

export { AppButton };
