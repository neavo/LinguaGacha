import * as React from "react";

import { badge_class_name, type BadgeTone } from "./badge-styles";

/** 透传原生 span 属性，供 Tooltip、姓名和状态提示共用。 */
function Badge({
  className,
  tone = "neutral",
  ...props
}: React.ComponentProps<"span"> & { tone?: BadgeTone }) {
  return (
    <span
      data-slot="badge"
      data-tone={tone}
      className={badge_class_name(tone, className)}
      {...props}
    />
  );
}

export { Badge };
