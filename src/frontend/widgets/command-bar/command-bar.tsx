import * as React from "react";

import { cn } from "@frontend/widgets/classnames";
import "@frontend/widgets/command-bar/command-bar.css";
import { Card, CardContent } from "@frontend/widgets/card/card";

type CommandBarProps = React.ComponentProps<"section"> & {
  hint?: React.ReactNode;
  actions: React.ReactNode;
};

function CommandBarToolbar({
  className,
  ...props
}: React.ComponentProps<"div">): React.JSX.Element {
  return <div className={cn("command-bar__toolbar", className)} {...props} />;
}

function CommandBarActions({
  className,
  ...props
}: React.ComponentProps<"div">): React.JSX.Element {
  return <div className={cn("command-bar__actions", className)} {...props} />;
}

function CommandBarHint({ className, ...props }: React.ComponentProps<"span">): React.JSX.Element {
  return <span className={cn("command-bar__hint", className)} {...props} />;
}

/** 承载页面顶部工具栏动作与右侧提示。 */
export function CommandBar({
  className,
  hint,
  actions,
  ...props
}: CommandBarProps): React.JSX.Element {
  return (
    <Card variant="toolbar" className={cn("command-bar", className)} {...props}>
      <CardContent>
        <CommandBarToolbar>
          <CommandBarActions>{actions}</CommandBarActions>
          {hint !== undefined ? <CommandBarHint>{hint}</CommandBarHint> : null}
        </CommandBarToolbar>
      </CardContent>
    </Card>
  );
}

/** 分隔工具栏内不同职责的按钮分组。 */
export function CommandBarSeparator({
  className,
  ...props
}: React.ComponentProps<"div">): React.JSX.Element {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      className={cn("command-bar__separator", className)}
      {...props}
    />
  );
}

/** 统一提供零间距动作组，避免每个页面重复声明连体按钮样式。 */
export function CommandBarGroup({
  className,
  ...props
}: React.ComponentProps<"div">): React.JSX.Element {
  return <div className={cn("command-bar__group", className)} {...props} />;
}
