import { cn } from "@frontend/widgets/classnames";
import "./badge.css";

export type BadgeTone = "neutral" | "brand" | "success" | "warning" | "failure";

// 仅彩色语义需要修饰类，neutral 直接使用 `.app-badge` 基础外观。
const BADGE_TONE_CLASS: Record<Exclude<BadgeTone, "neutral">, string> = {
  brand: "app-badge--brand",
  success: "app-badge--success",
  warning: "app-badge--warning",
  failure: "app-badge--failure",
};

/** 普通徽标和组合控件共用语义外观，尺寸与颜色值由 `badge.css` 维护。 */
export function badge_class_name(tone: BadgeTone = "neutral", class_name?: string): string {
  return cn("app-badge", tone === "neutral" ? undefined : BADGE_TONE_CLASS[tone], class_name);
}
