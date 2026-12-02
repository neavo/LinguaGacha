import { useEffect, useEffectEvent, useRef, useState } from "react";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import {
  apply_antigravity_auth_snapshot,
  useAntigravityAuthSnapshot,
} from "@frontend/app/state/model-auth-store";
import type { AntigravityAuthSnapshot } from "@shared/model-auth";

/** 对话框只持有手动重检的交互状态；连接事实由后端快照裁决。 */
export function useAntigravitySetup(close_settings: () => void) {
  const { t } = useI18n();
  const snapshot = useAntigravityAuthSnapshot();
  const [open, set_open] = useState(false);
  const [checking, set_checking] = useState(false);
  const pending = useRef(false);
  async function recheck() {
    if (pending.current) return;
    pending.current = true;
    set_checking(true);
    try {
      const { snapshot: next } = await api_fetch<{ snapshot: AntigravityAuthSnapshot }>(
        "/api/models/antigravity/check",
        { force: true },
      );
      if (apply_antigravity_auth_snapshot(next)) {
        if (next.status === "connected") {
          push_toast("success", t("model_page.antigravity.connected"));
        } else
          push_toast(
            "warning",
            t(
              next.status === "missing"
                ? "model_page.antigravity.missing"
                : "model_page.antigravity.login",
            ),
          );
      }
    } catch (error) {
      push_error_toast(t("app.feedback.model_request_failed"), error);
    } finally {
      pending.current = false;
      set_checking(false);
    }
  }
  const close = useEffectEvent(close_settings);
  useEffect(() => {
    if (snapshot?.status === "missing" || snapshot?.status === "disconnected") close();
    if (snapshot?.status === "connected") set_open(false);
  }, [snapshot]);
  return {
    open,
    set_open,
    checking: checking || snapshot?.status === "checking",
    recheck,
  };
}
