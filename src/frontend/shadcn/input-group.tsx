import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@frontend/shadcn/classnames";
import { Button } from "@frontend/shadcn/button";
import { FIELD_SURFACE_CLASS } from "@frontend/shadcn/field-styles";
import { Input } from "@frontend/shadcn/input";

/** 组合单行输入框与行内附加区，外框状态只跟随主输入控件，避免内部按钮禁用误触发整组禁用态。 */
function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        FIELD_SURFACE_CLASS,
        "group/input-group relative flex h-8 w-full min-w-0 items-center has-[[data-slot=input-group-control]:disabled]:cursor-not-allowed has-[[data-slot=input-group-control]:disabled]:bg-control-disabled has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:read-only]:bg-control-disabled has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:bg-destructive/5 has-[>[data-align=inline-end]]:[&>input]:pr-1.5 has-[>[data-align=inline-start]]:[&>input]:pl-1.5",
        className,
      )}
      {...props}
    />
  );
}

/** 行内附加区的起止排列样式。 */
const input_group_addon_variants = cva(
  "flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-sm font-medium text-muted-foreground select-none group-has-[[data-slot=input-group-control]:disabled]/input-group:text-control-disabled-foreground [&>svg:not([class*='size-'])]:size-4",
  {
    variants: {
      align: {
        "inline-start":
          "order-first pl-2 has-[>button]:ml-[-0.3rem] has-[>span>button]:ml-[-0.3rem]",
        "inline-end": "order-last pr-2 has-[>button]:mr-[-0.3rem] has-[>span>button]:mr-[-0.3rem]",
      },
    },
    defaultVariants: {
      align: "inline-start",
    },
  },
);

/** 承接输入框两侧的按钮或后缀文本，点击非按钮区域时将焦点交给主输入框。 */
function InputGroupAddon({
  className,
  align = "inline-start",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof input_group_addon_variants>) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(input_group_addon_variants({ align }), className)}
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

/** 输入框内嵌按钮的紧凑尺寸变体。 */
const input_group_button_variants = cva("flex items-center gap-2 text-sm shadow-none", {
  variants: {
    size: {
      xs: "h-6 gap-1 rounded-[calc(var(--radius)-3px)] px-1.5 [&>svg:not([class*='size-'])]:size-3.5",
      "icon-xs": "size-6 rounded-[calc(var(--radius)-3px)] p-0 has-[>svg]:p-0",
    },
  },
  defaultVariants: {
    size: "xs",
  },
});

/** 组合输入框内的轻量操作按钮。 */
function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  size = "xs",
  ...props
}: Omit<React.ComponentProps<typeof Button>, "size"> &
  VariantProps<typeof input_group_button_variants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(input_group_button_variants({ size }), className)}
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
