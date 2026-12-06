import * as React from "react";

import { cn } from "@frontend/widgets/classnames";
import { TEXT_FIELD_CLASS } from "@frontend/widgets/field-styles";

/** 应用文本输入基元：默认关闭拼写检查，并保留只读文本的选择能力。 */
function Input({ className, spellCheck = false, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      spellCheck={spellCheck}
      className={cn(
        TEXT_FIELD_CLASS,
        "h-8 w-full min-w-0 px-2.5 py-1 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-[length:var(--ui-font-size-13)] file:font-medium file:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
