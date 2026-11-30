import * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";

import { cn } from "@frontend/shadcn/classnames";
import { Button } from "@frontend/shadcn/button";

/** 承载详情抽屉的受控打开状态。 */
function Sheet(props: SheetPrimitive.Root.Props): React.JSX.Element {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

/** 右侧详情抽屉统一遮罩、关闭动作与打开后的可见焦点。 */
function SheetContent({
  className,
  children,
  closeLabel,
  ...props
}: Omit<SheetPrimitive.Popup.Props, "initialFocus"> & {
  closeLabel: string;
}): React.JSX.Element {
  const close_ref = React.useRef<HTMLButtonElement>(null); // 打开后聚焦可见关闭动作。
  return (
    <SheetPrimitive.Portal data-slot="sheet-portal">
      <SheetPrimitive.Backdrop
        data-slot="sheet-overlay"
        className="[-webkit-app-region:no-drag] fixed inset-0 z-(--ui-layer-overlay) bg-black/10 opacity-100 transition-opacity duration-200 ease-in-out supports-backdrop-filter:backdrop-blur-xs data-starting-style:opacity-0 data-ending-style:opacity-0 motion-reduce:transition-none"
      />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        initialFocus={close_ref}
        className={cn(
          "fixed inset-y-0 right-0 z-(--ui-layer-overlay) flex h-full flex-col border-l bg-clip-padding text-sm text-popover-foreground shadow-lg opacity-100 transition-[opacity,translate] duration-200 ease-in-out motion-reduce:transition-none data-starting-style:translate-x-[40px] data-starting-style:opacity-0 data-ending-style:translate-x-[40px] data-ending-style:opacity-0",
          className,
        )}
        {...props}
      >
        {children}
        <SheetPrimitive.Close
          data-slot="sheet-close"
          aria-label={closeLabel}
          render={
            <Button
              ref={close_ref}
              variant="ghost"
              className="absolute top-3 right-3"
              size="icon-sm"
            />
          }
        >
          <XIcon aria-hidden="true" />
        </SheetPrimitive.Close>
      </SheetPrimitive.Popup>
    </SheetPrimitive.Portal>
  );
}

export { Sheet, SheetContent };
