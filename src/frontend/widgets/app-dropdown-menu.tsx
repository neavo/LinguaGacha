import { type JSX, useRef } from "react";
import { MenuCloseContext } from "./app-dropdown-menu-context";
import { useWindowDeactivation } from "@frontend/widgets/interactions/use-window-deactivation";
import { ChevronRightIcon } from "lucide-react";
import { Menu as DropdownMenuPrimitive } from "@base-ui/react/menu";

import { cn } from "@frontend/widgets/classnames";
import {
  APP_MENU_POSITIONER_CLASS_NAME,
  APP_MENU_SUBMENU_SIDE_OFFSET,
  APP_MENU_VIEWPORT_PADDING,
  should_keep_submenu_open,
} from "@frontend/widgets/app-menu";
import "./app-menu.css";

type AppDropdownMenuContentProps = DropdownMenuPrimitive.Popup.Props &
  Pick<
    DropdownMenuPrimitive.Positioner.Props,
    "align" | "side" | "sideOffset" | "collisionPadding"
  > & {
    matchTriggerWidth?: boolean;
  };

/** 下拉菜单根节点：与调用方共用 actionsRef，使窗口失焦关闭经过 Base UI 原有状态通知入口。 */
function AppDropdownMenu({ actionsRef, ...props }: DropdownMenuPrimitive.Root.Props): JSX.Element {
  const local_actions = useRef<DropdownMenuPrimitive.Root.Actions | null>(null);
  const actions = actionsRef ?? local_actions;
  useWindowDeactivation(() => actions.current?.close());
  return (
    <MenuCloseContext value={() => actions.current?.close()}>
      <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} actionsRef={actions} />
    </MenuCloseContext>
  );
}

/** 下拉菜单触发器，承接打开状态与焦点归位。 */
function AppDropdownMenuTrigger({
  children,
  ...props
}: DropdownMenuPrimitive.Trigger.Props): JSX.Element {
  return (
    <DropdownMenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props}>
      {children}
    </DropdownMenuPrimitive.Trigger>
  );
}

/** 下拉菜单主浮层，默认至少与触发器等宽并保留视口安全边距。 */
function AppDropdownMenuContent({
  align = "center",
  side = "bottom",
  className,
  collisionPadding = APP_MENU_VIEWPORT_PADDING,
  matchTriggerWidth = true,
  sideOffset = 4,
  ...props
}: AppDropdownMenuContentProps): JSX.Element {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Positioner
        collisionPadding={collisionPadding}
        sideOffset={sideOffset}
        align={align}
        side={side}
        className={APP_MENU_POSITIONER_CLASS_NAME}
      >
        <DropdownMenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(
            "max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            "text-[length:var(--ui-font-size-13)]",
            matchTriggerWidth ? "min-w-(--anchor-width) w-max" : "w-max min-w-max",
            className,
          )}
          {...props}
        />
      </DropdownMenuPrimitive.Positioner>
    </DropdownMenuPrimitive.Portal>
  );
}

/** 下拉菜单分组容器，配合分组标题组织关联选项。 */
function AppDropdownMenuGroup(props: DropdownMenuPrimitive.Group.Props): JSX.Element {
  return <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

/** 下拉菜单普通项；传入 selected 时按可选列表样式预留左侧选择轨。 */
function AppDropdownMenuItem({
  className,
  inset,
  selected,
  variant = "default",
  onClick,
  ...props
}: DropdownMenuPrimitive.Item.Props & {
  inset?: boolean;
  selected?: boolean;
  variant?: "default" | "destructive";
}): JSX.Element {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-selected={selected === undefined ? undefined : String(selected)} // false 也输出标记，确保无命中项时可选列表仍保留左侧选择轨间距。
      data-variant={variant}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-[selected]:pl-3 data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      onClick={onClick}
      closeOnClick
      {...props}
    />
  );
}

/** 下拉菜单单选分组容器，管理组内唯一选中值。 */
function AppDropdownMenuRadioGroup(props: DropdownMenuPrimitive.RadioGroup.Props): JSX.Element {
  return <DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

/** 下拉菜单单选项，左侧预留 12px 承接全局选择轨。 */
function AppDropdownMenuRadioItem({
  className,
  children,
  inset,
  closeOnClick = true,
  ...props
}: DropdownMenuPrimitive.RadioItem.Props & {
  inset?: boolean;
}): JSX.Element {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-1.5 pl-3 outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      {...props}
      closeOnClick={closeOnClick}
    >
      {children}
    </DropdownMenuPrimitive.RadioItem>
  );
}

/** 菜单分组标题，采用弱化文字与选项正文区分。 */
function AppDropdownMenuLabel({
  className,
  inset,
  ...props
}: DropdownMenuPrimitive.GroupLabel.Props & {
  inset?: boolean;
}): JSX.Element {
  return (
    <DropdownMenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      {...props}
    />
  );
}

/** 菜单项之间的水平分割线。 */
function AppDropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>): JSX.Element {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

/** 子菜单共用鼠标命中规则，避免跨过触发器时提前关闭。 */
function AppDropdownMenuSub({
  onOpenChange,
  ...props
}: DropdownMenuPrimitive.SubmenuRoot.Props): JSX.Element {
  return (
    <DropdownMenuPrimitive.SubmenuRoot
      data-slot="dropdown-menu-sub"
      {...props}
      onOpenChange={(open, details) => {
        if (should_keep_submenu_open(open, details.reason)) {
          details.cancel();
          return;
        }
        onOpenChange?.(open, details);
      }}
    />
  );
}

/** 子菜单触发项：右侧 `pr-8` + `absolute right-2` 与 `app-menu.css` 预留列宽度严格对齐。 */
function AppDropdownMenuSubTrigger({
  className,
  inset,
  selected,
  children,
  ...props
}: DropdownMenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
  selected?: boolean;
}): JSX.Element {
  return (
    <DropdownMenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      data-selected={selected === undefined ? undefined : String(selected)} // false 也输出标记，确保无命中项时可选列表仍保留左侧选择轨间距。
      aria-current={selected ? "true" : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-[selected]:pl-3 data-inset:pl-7 data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="pointer-events-none absolute right-2" />
    </DropdownMenuPrimitive.SubmenuTrigger>
  );
}

/** 二级子菜单浮层，统一偏移、安全边距与层级。 */
function AppDropdownMenuSubContent({
  className,
  ...props
}: DropdownMenuPrimitive.Popup.Props): JSX.Element {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Positioner
        className={APP_MENU_POSITIONER_CLASS_NAME}
        collisionPadding={APP_MENU_VIEWPORT_PADDING}
        sideOffset={APP_MENU_SUBMENU_SIDE_OFFSET}
      >
        <DropdownMenuPrimitive.Popup
          data-slot="dropdown-menu-sub-content"
          className={cn(
            "min-w-[96px] origin-(--transform-origin) overflow-hidden rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            "text-[length:var(--ui-font-size-13)]",
            className,
          )}
          {...props}
        />
      </DropdownMenuPrimitive.Positioner>
    </DropdownMenuPrimitive.Portal>
  );
}

export {
  AppDropdownMenu,
  AppDropdownMenuContent,
  AppDropdownMenuGroup,
  AppDropdownMenuItem,
  AppDropdownMenuLabel,
  AppDropdownMenuRadioGroup,
  AppDropdownMenuRadioItem,
  AppDropdownMenuSeparator,
  AppDropdownMenuSub,
  AppDropdownMenuSubContent,
  AppDropdownMenuSubTrigger,
  AppDropdownMenuTrigger,
};
