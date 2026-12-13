import { type JSX, useEffect, useSyncExternalStore } from "react";

import { useI18n } from "@frontend/app/locale/locale-context";
import { AppConfirmDialog } from "@frontend/widgets/app-alert-dialog";
import {
  is_antigravity_risk_open,
  settle_antigravity_risk,
  subscribe_antigravity_risk,
} from "./antigravity-risk";

/** 全局唯一宿主：承载所有选模入口切入 Antigravity 前的可取消风险确认框。 */
export function AntigravityRiskDialog(): JSX.Element {
  const { t } = useI18n();
  const open = useSyncExternalStore(subscribe_antigravity_risk, is_antigravity_risk_open);

  useEffect(() => () => settle_antigravity_risk(false), []); // 宿主意外卸载时自动取消挂起请求，避免调用方永久悬空

  return (
    <AppConfirmDialog
      open={open}
      description={t("app.model.antigravity_risk_notice")}
      onConfirm={() => settle_antigravity_risk(true)}
      onClose={() => settle_antigravity_risk(false)}
    />
  );
}
