import type { JSX, ReactNode } from "react";

import { render_rich_text, type RichTextComponentMap } from "@frontend/app/locale/rich-text";
import { cn } from "@frontend/widgets/classnames";
import { Card, CardContent } from "@frontend/widgets/card/card";
import "@frontend/widgets/setting-card-row/setting-card-row.css";

type SettingCardRowProps = {
  variant?: "default" | "group";
  title: string;
  description: ReactNode;
  action: ReactNode;
  action_width?: "fixed" | "content";
  className?: string;
};

const DESCRIPTION_COMPONENT_MAP: RichTextComponentMap = {
  emphasis: (children) => {
    return <span className="setting-card-row__description-emphasis font-medium">{children}</span>;
  },
};

/** 组合说明与操作区，表面变体由所在页面或弹窗选择。 */
export function SettingCardRow(props: SettingCardRowProps): JSX.Element {
  const description_content =
    typeof props.description === "string"
      ? render_rich_text(props.description, DESCRIPTION_COMPONENT_MAP)
      : props.description;

  return (
    <Card
      variant={props.variant ?? "default"}
      className={cn(
        "setting-card-row",
        props.action_width === "content" && "setting-card-row--content-action",
        props.className,
      )}
    >
      <CardContent className="setting-card-row__content">
        <div className="setting-card-row__copy">
          <h2 className="setting-card-row__title font-medium">{props.title}</h2>
          <p className="setting-card-row__description">{description_content}</p>
        </div>

        <div className="setting-card-row__action">{props.action}</div>
      </CardContent>
    </Card>
  );
}
