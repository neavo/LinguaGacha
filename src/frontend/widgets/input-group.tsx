import * as React from "react";

import { AppButton } from "@frontend/widgets/app-button";
import { cn } from "@frontend/widgets/classnames";
import { FIELD_SURFACE_CLASS } from "@frontend/widgets/field-styles";
import { Input } from "@frontend/widgets/input";

/** 组合单行输入框与尾部附加区，外框状态只跟随主输入控件，避免内部按钮禁用误触发整组禁用态。 */
function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        FIELD_SURFACE_CLASS,
        "group/input-group relative flex h-8 w-full min-w-0 items-center has-[[data-slot=input-group-control]:disabled]:cursor-not-allowed has-[[data-slot=input-group-control]:disabled]:bg-control-disabled has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:read-only]:bg-control-disabled has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:bg-destructive/5 has-[>[data-align=inline-end]]:[&>input]:pr-1.5",
        className,
      )}
      {...props}
    />
  );
}

/** 承接输入框尾部的按钮或后缀文本，点击非按钮区域时将焦点交给主输入框。 */
function InputGroupAddon({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align="inline-end"
      className={cn(
        "order-last flex h-auto cursor-text items-center justify-center gap-2 py-1.5 pr-2 text-sm font-medium text-muted-foreground select-none group-has-[[data-slot=input-group-control]:disabled]/input-group:text-control-disabled-foreground has-[>button]:mr-[-5px] has-[>span>button]:mr-[-5px] [&>svg:not([class*='size-'])]:size-4",
        className,
      )}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) {
          return;
        }
        event.currentTarget.parentElement?.querySelector("input")?.focus();
      }}
      {...props}
    />
  );
}

/** 组合输入框内的紧凑图标按钮。 */
function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  ...props
}: Omit<React.ComponentProps<typeof AppButton>, "size">) {
  return (
    <AppButton
      type={type}
      variant={variant}
      size="icon-xs"
      className={cn(
        "flex size-6 items-center gap-2 rounded-[calc(var(--radius)-3px)] p-0 text-sm shadow-none has-[>svg]:p-0",
        className,
      )}
      {...props}
    />
  );
}

/** 组合输入框内的静态后缀文本，颜色继承附加区以同步响应禁用态。 */
function InputGroupText({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "flex items-center gap-2 text-sm [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

/** 组合输入框的主输入控件，去掉自身外框与底色，保留禁用/只读文字色以覆盖浏览器 UA 样式。 */
function InputGroupInput({ className, ...props }: React.ComponentProps<"input">) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        "flex-1 rounded-none border-0 bg-transparent read-only:bg-transparent disabled:bg-transparent aria-invalid:bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

export { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupInput };
