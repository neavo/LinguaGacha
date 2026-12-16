import type { JSX } from "react";
import { Toast } from "@base-ui/react/toast";
import { CircleCheckIcon, InfoIcon, OctagonXIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { desktop_toast_manager, type DesktopToastData } from "./desktop-toast";

import "./desktop-toaster.css";

const VISIBLE_TOAST_LIMIT = 4;
const TOAST_ICONS: Record<string, typeof InfoIcon> = {
  warning: TriangleAlertIcon,
  error: OctagonXIcon,
  success: CircleCheckIcon,
};

/** 渲染当前队列中的全部顶部通知，由 Base UI 统一维护堆叠、展开与定时关闭。 */
function DesktopToastList(): JSX.Element {
  const { toasts, close } = Toast.useToastManager<DesktopToastData>();
  const { t } = useI18n();
  const close_label = t("app.action.close");

  return (
    <>
      {toasts.map((toast) => {
        const { dismissible = true, action } = toast.data ?? {};
        const Icon = TOAST_ICONS[toast.type ?? ""] ?? InfoIcon;

        return (
          <Toast.Root
            key={toast.id}
            toast={toast}
            swipeDirection={dismissible ? ["up", "right"] : []}
            className="cn-toast"
            onKeyDown={(event) => {
              // 禁用滑动和关闭按钮后，Base UI 仍允许键盘关闭已聚焦的通知。
              if (!dismissible && event.key === "Escape") event.preventBaseUIHandler();
            }}
          >
            <Toast.Content className="cn-toast__content">
              {dismissible ? (
                <Toast.Close className="cn-toast__close" aria-label={close_label}>
                  <XIcon className="size-3" aria-hidden="true" />
                </Toast.Close>
              ) : null}
              <Icon className="cn-toast__icon" aria-hidden="true" />
              <div className="cn-toast__body">
                <Toast.Title className="cn-toast__title" />
                <Toast.Description className="cn-toast__description" />
              </div>
              {action !== undefined ? (
                <Toast.Action
                  className="cn-toast__action"
                  onClick={() => {
                    action.onClick();
                    close(toast.id);
                  }}
                >
                  {action.label}
                </Toast.Action>
              ) : null}
            </Toast.Content>
          </Toast.Root>
        );
      })}
    </>
  );
}

/** 顶部通知由窗口独立管理，底部进度不参与堆叠和悬停计时。 */
export function DesktopToaster(): JSX.Element {
  return (
    <Toast.Provider toastManager={desktop_toast_manager} limit={VISIBLE_TOAST_LIMIT}>
      <Toast.Portal>
        <Toast.Viewport className="cn-toast-viewport">
          <DesktopToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}
