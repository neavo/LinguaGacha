import { AppearanceProvider } from "@frontend/app/appearance/appearance-provider";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { DesktopToaster } from "@frontend/app/feedback/desktop-toaster";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import type { JSX, ReactNode } from "react";

/** 将已解析的窗口主题交给必须位于 AppearanceProvider 内部的视觉消费者。 */
function WindowVisualContent({ children }: { children: ReactNode }): JSX.Element {
  const { resolved_theme } = useAppearance();

  return (
    <TooltipProvider delay={120}>
      {children}
      <DesktopToaster theme={resolved_theme} />
    </TooltipProvider>
  );
}

/** 为各窗口提供共同的外观和反馈宿主。 */
export function WindowVisualProviders({ children }: { children: ReactNode }): JSX.Element {
  // 多窗口共享的视觉壳层只承载外观、tooltip 和提示，不读取项目或任务运行态
  return (
    <AppearanceProvider>
      <WindowVisualContent>{children}</WindowVisualContent>
    </AppearanceProvider>
  );
}
