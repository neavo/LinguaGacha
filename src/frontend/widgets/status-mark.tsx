import type { JSX } from "react";
import "./status-mark.css";

/** 全站状态灯语义：未激活虚圈、运行脉冲、成功、失败与静默柔灰。 */
export type StatusMarkTone = "dashed" | "running" | "success" | "error" | "muted";

/** 全站共享状态灯：传入 `label` 时作为状态图元暴露给辅助技术，省略时纯视觉装饰。 */
export function StatusMark({ tone, label }: { tone: StatusMarkTone; label?: string }): JSX.Element {
  const accessibility =
    label === undefined
      ? { "aria-hidden": true as const }
      : { role: "img" as const, "aria-label": label }; // 有标签时作为可读状态图元，否则隐藏于辅助树
  if (tone === "dashed") {
    return (
      <svg className="status-mark--dashed" viewBox="0 0 10 10" data-tone={tone} {...accessibility}>
        <circle cx="5" cy="5" r="3.75" />
      </svg>
    );
  }
  return <span className="status-mark" data-tone={tone} {...accessibility} />;
}
