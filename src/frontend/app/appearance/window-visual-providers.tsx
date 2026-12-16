import { AppearanceProvider } from "@frontend/app/appearance/appearance-provider";
import { DesktopToaster } from "@frontend/app/feedback/desktop-toaster";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import type { JSX, ReactNode } from "react";

/** 为各窗口提供共同的外观、Tooltip 和桌面通知宿主。 */
export function WindowVisualProviders({ children }: { children: ReactNode }): JSX.Element {
  return (
    <AppearanceProvider>
      <TooltipProvider delay={120}>
        {/* Base UI 只转发订阅后的通知，宿主必须先于页面的首次 effect 挂载。 */}
        <DesktopToaster />
        {children}
      </TooltipProvider>
    </AppearanceProvider>
  );
}
