import { useDevicePixelRatio } from "@frontend/widgets/interactions/use-device-pixel-ratio";
import {
  type JSX,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useI18n } from "@frontend/app/locale/locale-context";
import { AppButton } from "@frontend/widgets/app-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import "./media-viewport.css";
import {
  type MediaImage,
  type MediaMode,
  type MediaSize,
  type MediaPoint,
  calculate_media_fit_scale,
  clamp_media_pan,
} from "./media-geometry";

// 缩放范围与步长只定义画布手感，不属于媒体协议。
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
const EMPTY_MEDIA_SIZE: MediaSize = { width: 0, height: 0 };

type MediaViewportProps = {
  label: string;
  image: MediaImage;
  mode: MediaMode;
  extra_controls?: ReactNode;
  on_error?: () => void; // 图片加载失败由内容拥有者反馈。
};

/** 图标按钮的可见提示与辅助名称使用同一文案。 */
export function MediaControl(props: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <AppButton
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
          >
            {props.children}
          </AppButton>
        }
      />
      <TooltipContent>{props.label}</TooltipContent>
    </Tooltip>
  );
}

/** 图片与文档共用的居中画布；内容身份变化由调用方通过 key 重置视图。 */
export function MediaViewport(props: MediaViewportProps): JSX.Element {
  const { t } = useI18n();
  const viewport_ref = useRef<HTMLDivElement | null>(null);
  const image_ref = useRef<HTMLImageElement | null>(null);
  const pixel_ratio = useDevicePixelRatio();
  const drag_ref = useRef<{
    pointer_id: number;
    start: MediaPoint;
    pan: MediaPoint;
  } | null>(null);
  const [viewport, set_viewport] = useState<MediaSize>({ width: 0, height: 0 }); // 视口尺寸与媒体固有尺寸分别测量。
  const [loaded, set_loaded] = useState({ url: "", width: 0, height: 0 }); // 固有尺寸绑定 URL，换图期间不沿用旧尺寸。
  const media: MediaSize = loaded.url === props.image.url ? loaded : EMPTY_MEDIA_SIZE;
  const [zoom, set_zoom] = useState(1); // 倍率相对于居中适应尺寸。
  const [pan, set_pan] = useState<MediaPoint>({ x: 0, y: 0 }); // 平移以画布中心为原点。
  const [dragging, set_dragging] = useState(false);
  const fit_scale = calculate_media_fit_scale(
    viewport,
    media,
    props.image.mime === "image/svg+xml" ? 1 : pixel_ratio,
    props.mode,
  );
  const ready = fit_scale > 0;

  /** 固有尺寸只来自图像；缓存命中和异步加载走同一入口。 */
  const measure_image = useCallback((): void => {
    const image = image_ref.current;
    if (image?.complete && image.naturalWidth > 0) {
      set_loaded({ url: props.image.url, width: image.naturalWidth, height: image.naturalHeight });
    }
  }, [props.image.url]);
  useEffect(measure_image, [measure_image]);

  /** 把任意平移值收敛到当前尺寸与倍率允许的范围。 */
  const clamp_pan = useCallback(
    (next_pan: MediaPoint, next_zoom = zoom): MediaPoint =>
      clamp_media_pan(next_pan, viewport, media, fit_scale, next_zoom),
    [fit_scale, media, viewport, zoom],
  );
  // 渲染期按最新尺寸夹取平移，避免媒体停留在新的可见范围外。
  const clamped_pan = ready ? clamp_pan(pan) : pan;

  /** 恢复适应画布的初始缩放与中心位置。 */
  const reset_view = useCallback((): void => {
    set_zoom(1);
    set_pan({ x: 0, y: 0 });
  }, []);

  /** 围绕指定画布坐标缩放，并保持该坐标下的媒体内容稳定。 */
  const zoom_to = useCallback(
    (next_zoom: number, pointer: MediaPoint = { x: 0, y: 0 }): void => {
      if (!ready) return;
      const bounded_zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next_zoom));
      const ratio = bounded_zoom / zoom;
      const next_pan = {
        x: pointer.x - (pointer.x - clamped_pan.x) * ratio,
        y: pointer.y - (pointer.y - clamped_pan.y) * ratio,
      };
      set_zoom(bounded_zoom);
      set_pan(clamp_pan(next_pan, bounded_zoom));
    },
    [clamp_pan, clamped_pan.x, clamped_pan.y, ready, zoom],
  );

  // 隐藏标签的零尺寸不覆盖上次视口，恢复后由 ResizeObserver 重新测量。
  useEffect(() => {
    const element = viewport_ref.current;
    if (!element) return;
    const measure = (): void => {
      if (element.clientWidth > 0 && element.clientHeight > 0)
        set_viewport({ width: element.clientWidth, height: element.clientHeight });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  /** 滚轮围绕当前指针连续缩放。 */
  useEffect(() => {
    const element = viewport_ref.current;
    if (element === null) return;
    const handle_wheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoom_to(zoom * Math.pow(ZOOM_STEP, -event.deltaY / 100), {
        x: event.clientX - (rect.left + rect.width / 2),
        y: event.clientY - (rect.top + rect.height / 2),
      });
    };
    // 原生非 passive 监听确保滚轮只缩放画布，不滚动弹窗或外层页面。
    element.addEventListener("wheel", handle_wheel, { passive: false });
    return () => element.removeEventListener("wheel", handle_wheel);
  }, [zoom, zoom_to]);

  /** 仅在媒体超出视口时接管主指针拖动。 */
  const handle_pointer_down = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || (event.target as Element).closest("button") !== null || !ready)
      return;
    event.currentTarget.focus({ preventScroll: true });
    const can_pan =
      media.width * fit_scale * zoom > viewport.width ||
      media.height * fit_scale * zoom > viewport.height;
    if (!can_pan) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag_ref.current = {
      pointer_id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      pan: clamped_pan,
    };
    set_dragging(true);
  };

  /** 根据拖动起点计算平移，避免增量事件误差累积。 */
  const handle_pointer_move = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = drag_ref.current;
    if (drag === null || drag.pointer_id !== event.pointerId) return;
    set_pan(
      clamp_pan({
        x: drag.pan.x + event.clientX - drag.start.x,
        y: drag.pan.y + event.clientY - drag.start.y,
      }),
    );
  };

  /** 结束当前指针拖动并释放捕获。 */
  const stop_drag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (drag_ref.current?.pointer_id !== event.pointerId) return;
    drag_ref.current = null;
    set_dragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      ref={viewport_ref}
      className={`media-viewport__viewport${dragging ? " is-dragging" : ""}`}
      tabIndex={0}
      role="group"
      aria-label={props.label}
      onPointerDown={handle_pointer_down}
      onPointerMove={handle_pointer_move}
      onPointerUp={stop_drag}
      onPointerCancel={stop_drag}
      onLostPointerCapture={stop_drag}
      onDragStart={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          zoom_to(zoom * ZOOM_STEP);
        } else if (event.key === "-") {
          event.preventDefault();
          zoom_to(zoom / ZOOM_STEP);
        } else if (event.key === "0") {
          event.preventDefault();
          reset_view();
        }
      }}
    >
      <div className="media-viewport__controls" role="toolbar" aria-label={props.label}>
        <MediaControl
          label={t("app.media.zoom_out")}
          disabled={!ready || zoom <= MIN_ZOOM}
          onClick={() => zoom_to(zoom / ZOOM_STEP)}
        >
          <ZoomOut aria-hidden="true" />
        </MediaControl>
        <MediaControl
          label={t("app.media.zoom_in")}
          disabled={!ready || zoom >= MAX_ZOOM}
          onClick={() => zoom_to(zoom * ZOOM_STEP)}
        >
          <ZoomIn aria-hidden="true" />
        </MediaControl>
        <MediaControl label={t("app.media.reset_zoom")} disabled={!ready} onClick={reset_view}>
          <RotateCcw aria-hidden="true" />
        </MediaControl>
        {props.extra_controls}
      </div>
      <div className="media-viewport__media" style={{ visibility: ready ? "visible" : "hidden" }}>
        <div
          className="media-viewport__content"
          style={{
            transform: `translate3d(${clamped_pan.x}px, ${clamped_pan.y}px, 0) scale(${fit_scale * zoom})`,
          }}
        >
          <img
            key={props.image.url}
            ref={image_ref}
            src={props.image.url}
            alt={props.label}
            onLoad={measure_image}
            onError={props.on_error}
            draggable={false}
          />
        </div>
      </div>
    </div>
  );
}
