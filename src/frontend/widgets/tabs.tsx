import type { JSX } from "react";
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";

import { cn } from "@frontend/widgets/classnames";

/** 承载同一对象内的局部视图标签容器。 */
function Tabs({ className, ...props }: TabsPrimitive.Root.Props): JSX.Element {
  return (
    <TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col", className)} {...props} />
  );
}

/** 分段标签条，统一背景、内边距与紧凑高度。 */
function TabsList({ className, ...props }: TabsPrimitive.List.Props): JSX.Element {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        "inline-flex h-8 w-fit items-center rounded-[var(--ui-radius-button)] bg-muted p-1 text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** 单个标签切换按钮，激活态浮出 `popover` 表面。 */
function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props): JSX.Element {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex h-6 min-w-16 items-center justify-center rounded-[var(--ui-radius-button)] px-3 text-xs font-medium transition-colors outline-none hover:text-foreground focus-visible:outline-1 focus-visible:outline-offset-[-1px] focus-visible:outline-ring data-active:bg-popover data-active:text-foreground data-active:shadow-xs disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/** 标签对应的内容面板，允许在弹性容器内收缩滚动。 */
function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props): JSX.Element {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn("min-h-0 flex-1 outline-none", className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
