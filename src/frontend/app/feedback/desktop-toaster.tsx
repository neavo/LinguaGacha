import type { CSSProperties, JSX } from "react";
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

import "./desktop-toaster.css";

/** 渲染窗口共享的 Sonner 通知宿主，与桌面通知 API 共用统一样式约定。 */
export function DesktopToaster(props: ToasterProps): JSX.Element {
  return (
    <Sonner
      position="top-center"
      offset={{
        top: 56,
      }}
      visibleToasts={4}
      closeButton
      expand={false}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
          fontFamily: "var(--ui-font-family-base)",
        } as CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
          content: "cn-toast__content",
          title: "cn-toast__title",
          description: "cn-toast__description",
          icon: "cn-toast__icon",
          closeButton: "cn-toast__close",
          success: "cn-toast--success",
          info: "cn-toast--info",
          warning: "cn-toast--warning",
          error: "cn-toast--error",
        },
      }}
      {...props}
    />
  );
}
