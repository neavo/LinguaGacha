import * as React from "react";

import { cn } from "@frontend/widgets/classnames";
import { TEXT_FIELD_CLASS } from "@frontend/widgets/field-styles";

/** 应用多行输入基元：默认关闭拼写检查，并保留只读文本的选择能力。 */
function Textarea({ className, spellCheck = false, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      spellCheck={spellCheck}
      className={cn(TEXT_FIELD_CLASS, "min-h-[160px] w-full px-3 py-2", className)}
      {...props}
    />
  );
}

export { Textarea };
