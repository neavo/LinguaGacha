import { Loader2Icon } from "lucide-react";

import { cn } from "@frontend/widgets/classnames";

/** 加载图形只负责视觉反馈，动态状态由拥有者使用本地化文案和 `aria-busy` 表达。 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon
      {...props}
      data-slot="spinner"
      aria-hidden="true"
      className={cn("size-4 animate-spin", className)}
    />
  );
}

export { Spinner };
