import { type JSX, useRef, type ComponentProps } from "react";
import { useWindowDeactivation } from "@frontend/widgets/interactions/use-window-deactivation";
import { ChevronRightIcon } from "lucide-react";
import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";

import { cn } from "@frontend/widgets/classnames";
import { Kbd } from "@frontend/widgets/kbd";
import {
  APP_MENU_POSITIONER_CLASS_NAME,
  APP_MENU_SUBMENU_SIDE_OFFSET,
  APP_MENU_VIEWPORT_PADDING,
  should_keep_submenu_open,
} from "@frontend/widgets/app-menu";
import "./app-menu.css";

/** 右键菜单根节点：与调用方共用 actionsRef，使窗口失焦关闭经过 Base UI 原有状态通知入口。 */
function AppContextMenu({ actionsRef, ...props }: ContextMenuPrimitive.Root.Props): JSX.Element {
  const local_actions = useRef<ContextMenuPrimitive.Root.Actions | null>(null);
  const actions = actionsRef ?? local_actions;
  useWindowDeactivation(() => actions.current?.close());
  return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} actionsRef={actions} />;
}

/** 右键菜单触发区域，默认禁选文本避免误选干扰右键交互。 */
function AppContextMenuTrigger({
  className,
  children,
  ...props
}: ContextMenuPrimitive.Trigger.Props): JSX.Element {
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      className={cn("select-none", className)}
      {...props}
    >
      {children}
    </ContextMenuPrimitive.Trigger>
  );
}

/** 右键菜单分组容器，用于聚合关联命令项。 */
function AppContextMenuGroup(props: ContextMenuPrimitive.Group.Props): JSX.Element {
  return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />;
}

/** 菜单项之间的水平分割线。 */
function AppContextMenuSeparator({
  className,
  ...props
}: ContextMenuPrimitive.Separator.Props): JSX.Element {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

/** 子菜单共用鼠标命中规则，避免跨过触发器时提前关闭。 */
function AppContextMenuSub({
  onOpenChange,
  ...props
}: ContextMenuPrimitive.SubmenuRoot.Props): JSX.Element {
  return (
    <ContextMenuPrimitive.SubmenuRoot
      data-slot="context-menu-sub"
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

/** 右键单选分组容器，管理组内唯一选中值。 */
function AppContextMenuRadioGroup(props: ContextMenuPrimitive.RadioGroup.Props): JSX.Element {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />;
}

/** 右键菜单主浮层，统一视口安全边距、层级与弹出动效。 */
function AppContextMenuContent({
  className,
  collisionPadding = APP_MENU_VIEWPORT_PADDING,
  side = "right",
  ...props
}: ContextMenuPrimitive.Popup.Props &
  Pick<ContextMenuPrimitive.Positioner.Props, "collisionPadding"> & {
    side?: "top" | "right" | "bottom" | "left";
  }): JSX.Element {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Positioner
        className={APP_MENU_POSITIONER_CLASS_NAME}
        collisionPadding={collisionPadding}
        side={side}
      >
        <ContextMenuPrimitive.Popup
          data-slot="context-menu-content"
          className={cn(
            "max-h-(--available-height) min-w-36 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            "w-max min-w-36 text-[length:var(--ui-font-size-13)]",
            className,
          )}
          {...props}
        />
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

/** 右键普通命令项，支持常规与危险态视觉区分。 */
function AppContextMenuItem({
  className,
  inset,
  variant = "default",
  onClick,
  ...props
}: ContextMenuPrimitive.Item.Props & {
  inset?: boolean;
  variant?: "default" | "destructive";
}): JSX.Element {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 focus:*:[svg]:text-accent-foreground data-[variant=destructive]:*:[svg]:text-destructive",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      onClick={onClick}
      closeOnClick
      {...props}
    />
  );
}

/** 子菜单触发项：右侧 `pr-8` + `absolute right-2` 与 `app-menu.css` 预留列宽度严格对齐。 */
function AppContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: ContextMenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
}): JSX.Element {
  return (
    <ContextMenuPrimitive.SubmenuTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="pointer-events-none absolute right-2" />
    </ContextMenuPrimitive.SubmenuTrigger>
  );
}

/** 右键二级子菜单浮层，与主菜单保持一致的安全边距与层级。 */
function AppContextMenuSubContent({
  className,
  ...props
}: ContextMenuPrimitive.Popup.Props): JSX.Element {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Positioner
        className={APP_MENU_POSITIONER_CLASS_NAME}
        collisionPadding={APP_MENU_VIEWPORT_PADDING}
        sideOffset={APP_MENU_SUBMENU_SIDE_OFFSET}
      >
        <ContextMenuPrimitive.Popup
          data-slot="context-menu-sub-content"
          className={cn(
            "min-w-32 origin-(--transform-origin) overflow-hidden rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            "text-[length:var(--ui-font-size-13)] ring-1 ring-foreground/10",
            className,
          )}
          {...props}
        />
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

/** 右键单选项，左侧预留 12px 承接全局选择轨。 */
function AppContextMenuRadioItem({
  className,
  children,
  inset,
  closeOnClick = true,
  ...props
}: ContextMenuPrimitive.RadioItem.Props & {
  inset?: boolean;
}): JSX.Element {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default items-center gap-1.5 rounded-md py-1 pr-1.5 pl-3 outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "text-[length:var(--ui-font-size-13)]",
        className,
      )}
      {...props}
      closeOnClick={closeOnClick}
    >
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
}

/** 菜单只拥有尾部布局，键帽语义与外观由 Kbd 统一维护。 */
function AppContextMenuShortcut({ className, ...props }: ComponentProps<typeof Kbd>): JSX.Element {
  return <Kbd className={cn("ml-auto shrink-0", className)} {...props} />;
}

export {
  AppContextMenu,
  AppContextMenuContent,
  AppContextMenuGroup,
  AppContextMenuItem,
  AppContextMenuRadioGroup,
  AppContextMenuRadioItem,
  AppContextMenuSeparator,
  AppContextMenuShortcut,
  AppContextMenuSub,
  AppContextMenuSubContent,
  AppContextMenuSubTrigger,
  AppContextMenuTrigger,
};
