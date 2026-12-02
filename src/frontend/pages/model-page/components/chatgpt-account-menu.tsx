import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { type JSX, type ReactNode, useEffect, useEffectEvent } from "react";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  apply_model_auth_snapshot,
  useModelAuthSnapshot,
} from "@frontend/app/state/model-auth-store";
import type { ChatGPTAuthSnapshot } from "@shared/model-auth";
import { LogIn, LogOut } from "lucide-react";
import {
  AppDropdownMenuGroup,
  AppDropdownMenuItem,
  AppDropdownMenuSeparator,
} from "@frontend/widgets/app-dropdown-menu";

/** 账户只通过模型管理通道操作；目录和接口测试由原有按钮触发。 */
export function ChatGPTAccountMenu(props: {
  readonly: boolean;
  on_logout: () => void;
  on_login: () => void;
  children: ReactNode;
}): JSX.Element {
  const { t } = useI18n();
  const snapshot = useModelAuthSnapshot();
  const report_error = useEffectEvent((error: unknown) =>
    push_error_toast(t("app.feedback.model_request_failed"), error),
  );
  useEffect(() => {
    let cancelled = false;
    // 只补读本地账户摘要，让 CLI 的退出或重新登录在再次打开设置时可见。
    void api_fetch<{ snapshot: ChatGPTAuthSnapshot }>("/api/models/auth/snapshot", {})
      .then((result) => {
        if (!cancelled) apply_model_auth_snapshot(result.snapshot);
      })
      .catch((error: unknown) => {
        if (!cancelled) report_error(error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const connected = snapshot?.connected;
  const account_action = (
    <AppDropdownMenuGroup>
      <AppDropdownMenuItem
        disabled={props.readonly || snapshot === null}
        onClick={connected ? props.on_logout : props.on_login}
      >
        {connected ? <LogOut /> : <LogIn />}
        {t(connected ? "model_page.auth.logout" : "model_page.auth.login")}
      </AppDropdownMenuItem>
    </AppDropdownMenuGroup>
  );

  if (!connected) return account_action;
  return (
    <>
      {props.children}
      <AppDropdownMenuSeparator />
      {account_action}
    </>
  );
}
