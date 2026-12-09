import * as React from "react";
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { cn } from "@frontend/widgets/classnames";
import { useWindowDeactivation } from "@frontend/widgets/interactions/use-window-deactivation";

const TOOLTIP_SIDE_OFFSET = 8; // 包含箭头向外伸出的 6px 与箭头尖端到触发器的 2px 留白。

const tooltipContentClassName =
  "relative box-border flex w-max min-w-0 max-w-[min(320px,var(--available-width))] items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background origin-(--transform-origin) whitespace-normal wrap-anywhere has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95";
const tooltipArrowClassName =
  "relative block h-1.5 w-3 overflow-clip data-[side=bottom]:top-[-6px] data-[side=left]:right-[-9px] data-[side=left]:rotate-90 data-[side=right]:left-[-9px] data-[side=right]:-rotate-90 data-[side=top]:bottom-[-6px] data-[side=top]:rotate-180 before:absolute before:bottom-0 before:left-1/2 before:h-[calc(6px*sqrt(2))] before:w-[calc(6px*sqrt(2))] before:bg-foreground before:content-[''] before:[transform:translate(-50%,50%)_rotate(45deg)]";
const TooltipWindowContext = React.createContext(false);
const TooltipHandleContext = React.createContext<{
  handle: NonNullable<TooltipPrimitive.Root.Props["handle"]>;
  disabled: boolean;
} | null>(null);

/** 窗口失活后暂停提示，新的键盘或指针操作恢复交互。 */
function TooltipProvider({
  delay = 0,
  children,
  ...props
}: TooltipPrimitive.Provider.Props): React.JSX.Element {
  const [suppressed, set_suppressed] = React.useState(false);
  const pointer = React.useRef<{ x: number; y: number } | null>(null);
  useWindowDeactivation(() => set_suppressed(true));

  React.useEffect(() => {
    const release = (): void => {
      set_suppressed(false);
    };
    // 恢复窗口可能重复发送原位置的指针事件，坐标变化才重新启用悬停。
    const move = (event: PointerEvent): void => {
      const previous = pointer.current;
      pointer.current = { x: event.clientX, y: event.clientY };
      if (previous === null || previous.x !== event.clientX || previous.y !== event.clientY)
        release();
    };

    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerdown", release, true);
    window.addEventListener("keydown", release, true);

    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerdown", release, true);
      window.removeEventListener("keydown", release, true);
    };
  }, []);

  return (
    <TooltipWindowContext.Provider value={suppressed}>
      <TooltipPrimitive.Provider delay={delay} {...props}>
        {children}
      </TooltipPrimitive.Provider>
    </TooltipWindowContext.Provider>
  );
}

/** 共享 handle 保持触发器身份，并承接窗口关闭与悬停恢复。 */
function Tooltip({ disabled, handle, ...props }: TooltipPrimitive.Root.Props): React.JSX.Element {
  const suppressed = React.useContext(TooltipWindowContext);
  const [local_handle] = React.useState(() => TooltipPrimitive.createHandle());
  const tooltip_handle = handle ?? local_handle;
  useWindowDeactivation(() => tooltip_handle.close());

  return (
    <TooltipHandleContext.Provider value={{ handle: tooltip_handle, disabled: Boolean(disabled) }}>
      <TooltipPrimitive.Root {...props} handle={tooltip_handle} disabled={disabled || suppressed} />
    </TooltipHandleContext.Provider>
  );
}

/** 为同一触发器内的恢复移动补足悬停入口，保留消费方事件处理。 */
function TooltipTrigger({
  children,
  handle,
  id,
  disabled,
  onMouseMove,
  ...props
}: TooltipPrimitive.Trigger.Props): React.JSX.Element {
  const inherited = React.useContext(TooltipHandleContext);
  const suppressed = React.useContext(TooltipWindowContext);
  const generated_id = React.useId();
  const trigger_id = id ?? generated_id;
  const tooltip_handle = handle ?? inherited?.handle;
  const resume_hover = React.useRef(false);
  React.useLayoutEffect(() => {
    if (suppressed) resume_hover.current = true;
  }, [suppressed]);
  return (
    <TooltipPrimitive.Trigger
      {...props}
      data-tooltip-trigger="" // 使用独立标记识别触发器，避免覆盖 render 宿主组件的 data-slot。
      id={trigger_id}
      handle={tooltip_handle}
      disabled={disabled}
      onMouseMove={(event) => {
        onMouseMove?.(event);
        // 恢复后在同一触发器内移动可能没有 mouseenter，公开 handle 可恢复悬停且保留定位锚点。
        if (
          resume_hover.current &&
          !suppressed &&
          !disabled &&
          !inherited?.disabled &&
          !event.defaultPrevented &&
          event.target instanceof Element &&
          event.target.closest("[data-tooltip-trigger]") === event.currentTarget
        ) {
          resume_hover.current = false;
          tooltip_handle?.open(trigger_id);
        }
      }}
    >
      {children}
    </TooltipPrimitive.Trigger>
  );
}

/** 浮层统一补偿箭头尺寸，消费方只选择方向和对齐方式。 */
function TooltipContent({
  className,
  side = "top",
  align = "center",
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<TooltipPrimitive.Positioner.Props, "side" | "align" | "alignOffset">): React.JSX.Element {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        data-slot="tooltip-positioner"
        side={side}
        sideOffset={TOOLTIP_SIDE_OFFSET}
        align={align}
        alignOffset={alignOffset}
        collisionPadding={8}
        arrowPadding={8}
        className="isolate max-w-(--available-width) z-(--ui-layer-tooltip) [-webkit-app-region:no-drag]"
      >
        <TooltipPrimitive.Popup
          role="tooltip"
          data-slot="tooltip-content"
          className={cn(tooltipContentClassName, className)}
          {...props}
        >
          {children}
          <TooltipPrimitive.Arrow className={tooltipArrowClassName} />
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

/** 外层承接禁用控件的悬停，并转交触发器注入的事件、属性和 ref。 */
function TooltipTarget({ className, ...props }: React.ComponentProps<"span">): React.JSX.Element {
  return <span {...props} className={cn("inline-flex", className)} />;
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, TooltipTarget };
