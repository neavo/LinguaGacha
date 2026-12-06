import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { useDevicePixelRatio } from "@frontend/widgets/interactions/use-device-pixel-ratio";
import {
  draw_lingua_mascot,
  MASCOT_CANVAS_CSS_SIZE,
  type MascotTheme,
} from "./lingua-mascot-sprites";
import {
  clamp_x_ratio,
  is_blinking_tick,
  MASCOT_TIMING,
  parse_x_ratio,
  resolve_fall_duration_ms,
  resolve_mascot_pose,
  resolve_poke_reaction,
  resolve_stroll_offset_px,
  resolve_tick_interval,
  type MascotInteraction,
  type MascotPose,
  type MascotSignals,
} from "./lingua-mascot-state";
import "./agent-mascot.css";

const X_RATIO_STORAGE_KEY = "lg-agent-mascot-x-ratio"; // 本机停靠横向比例存储键
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"; // 系统减动效媒体查询
const GRAVITY_FALL_EASING = "cubic-bezier(0.55, 0.055, 0.675, 0.19)"; // 自由落体加速曲线
const MAX_TILT_DEG = 14; // 拖拽横移时的最大惯性倾角
const LIFT_TOP_MARGIN_PX = 8; // 拎起时距离对话页容器顶边的安全留白

/** 订阅系统减动效偏好变化。 */
function subscribe_reduced_motion(notify: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

/** 读取当前系统减动效偏好。 */
function read_reduced_motion(): boolean {
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** 一次指针拖拽会话的起点与边界快照。 */
type DragSession = {
  pointer_id: number;
  start_client_x: number;
  start_client_y: number;
  start_left: number;
  start_offset_y: number;
  max_left: number;
  max_lift_px: number;
  moved: boolean;
  last_client_x: number;
};

/** 拖拽与自由落体期间的瞬时悬空渲染态。 */
type AirborneState = Readonly<{
  dragging: boolean;
  left: number | null;
  offset_y: number;
  tilt_deg: number;
  fall_ms: number | null;
}>;

/** 桌宠平稳落地时的默认悬空态。 */
const GROUNDED_STATE: AirborneState = Object.freeze({
  dragging: false,
  left: null,
  offset_y: 0,
  tilt_deg: 0,
  fall_ms: null,
});

/** 仅由 ref 持有的交互时间窗（dragging 由 AirborneState 单源维护）。 */
type TimedInteraction = Omit<MascotInteraction, "dragging">;

type AgentMascotProps = Readonly<{
  active: boolean;
  agent_running: boolean;
  attention: boolean;
  has_error: boolean;
  has_queue: boolean;
  queue_ref?: RefObject<HTMLDivElement | null>;
  celebration_key: string | null;
}>;

/** 计算指针当前坐标对应的合法横轨位置与向上拎起偏移。 */
function resolve_drag_position(
  session: DragSession,
  client_x: number,
  client_y: number,
): Readonly<{ left: number; offset_y: number }> {
  const left = Math.max(
    0,
    Math.min(session.max_left, session.start_left + (client_x - session.start_client_x)),
  );
  const offset_y = Math.max(
    -session.max_lift_px,
    Math.min(0, session.start_offset_y + (client_y - session.start_client_y)),
  );
  return { left, offset_y };
}

/**
 * 挂在 Agent 操作区顶边的像素灵瓜娘桌宠。
 * 独立订阅批量任务与主题，避免高频任务指标引发整个对话页重渲染。
 */
export function AgentMascot(props: AgentMascotProps): JSX.Element {
  const appearance = useAppearance();
  const batch = useBatchTaskSession();
  const dpr = useDevicePixelRatio();
  const reduced_motion = useSyncExternalStore(subscribe_reduced_motion, read_reduced_motion);

  const theme: MascotTheme = appearance.resolved_theme === "dark" ? "dark" : "light";
  const batch_running = batch.metrics.kind !== null;
  const any_running = props.agent_running || batch_running;

  const rail_ref = useRef<HTMLDivElement>(null);
  const canvas_ref = useRef<HTMLCanvasElement>(null);
  const [rail_width, set_rail_width] = useState(0); // 横轨实时宽度，用于比例定位
  const [dock_lift_px, set_dock_lift_px] = useState(0); // 队列展开时相对操作区顶边的抬升距离
  const [x_ratio, set_x_ratio] = useState<number>(() =>
    parse_x_ratio(window.localStorage.getItem(X_RATIO_STORAGE_KEY)),
  );
  const [airborne, set_airborne] = useState<AirborneState>(GROUNDED_STATE);
  const [window_active, set_window_active] = useState<boolean>(
    () => !document.hidden && document.hasFocus(),
  );
  const [tick, set_tick] = useState(0); // 像素节拍与瞬时交互刷新计数器

  const drag_ref = useRef<DragSession | null>(null);
  const fall_timer_ref = useRef<number | null>(null);
  const poke_combo_ref = useRef<{ count: number; at: number }>({ count: 0, at: 0 });
  const interaction_ref = useRef<TimedInteraction>({
    celebrating: false,
    happy_until: 0,
    pout_until: 0,
    dizzy_until: 0,
    error_until: 0,
    land_until: 0,
    last_active_at: Date.now(),
  });
  const prev_running_ref = useRef(any_running);
  const prev_error_ref = useRef(props.has_error);
  const prev_celebration_ref = useRef<string | null>(props.celebration_key);

  /** 清理尚未触地的自由落体定时器。 */
  function clear_fall_timer(): void {
    if (fall_timer_ref.current !== null) {
      window.clearTimeout(fall_timer_ref.current);
      fall_timer_ref.current = null;
    }
  }

  /** 在松手落地或定时触地瞬间统一结算回弹、高空眩晕与活跃时间戳。 */
  function commit_landing(lift_px: number): void {
    const land_now = Date.now();
    const dizzy_until =
      lift_px >= MASCOT_TIMING.DIZZY_LIFT_THRESHOLD_PX
        ? land_now + MASCOT_TIMING.DIZZY_DURATION_MS
        : interaction_ref.current.dizzy_until;
    interaction_ref.current = {
      ...interaction_ref.current,
      celebrating: false,
      dizzy_until,
      land_until: land_now + MASCOT_TIMING.LAND_BOUNCE_MS,
      last_active_at: land_now,
    };
    set_airborne(GROUNDED_STATE);
    set_tick((value) => value + 1);
  }

  // 卸载时回收可能尚未触地的自由落体定时器。
  useEffect(() => () => clear_fall_timer(), []);

  // 监测横轨宽度变化，窗口、侧栏或队列停靠切换时按比例保持安全位置。
  useLayoutEffect(() => {
    const node = rail_ref.current;
    if (!node) return;
    const sync_width = (width: number): void => {
      if (width > 0) set_rail_width(width);
    };
    sync_width(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) sync_width(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // 队列展开时实时测量队列卡片顶边与操作区顶边间距，平滑站到队列顶框线上避免穿模。
  useLayoutEffect(() => {
    if (!props.has_queue) {
      set_dock_lift_px(0);
      return;
    }
    const op_el = rail_ref.current?.parentElement;
    const queue_el = props.queue_ref?.current;
    if (!op_el || !queue_el) {
      set_dock_lift_px(0);
      return;
    }
    const sync_lift = (): void => {
      const next = Math.max(
        0,
        Math.round(op_el.getBoundingClientRect().top - queue_el.getBoundingClientRect().top),
      );
      set_dock_lift_px(next);
    };
    sync_lift();
    window.addEventListener("resize", sync_lift);
    const observer = new ResizeObserver(sync_lift);
    observer.observe(queue_el);
    observer.observe(op_el);
    // 状态区位于操作区正上方，监听其高度变化以覆盖状态行与队列同框时的位移。
    const status_el = op_el.previousElementSibling;
    if (status_el instanceof HTMLElement) {
      observer.observe(status_el);
    }
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync_lift);
    };
  }, [props.has_queue, props.queue_ref]);

  // 窗口失焦或页面隐藏时停表并安全收尾进行中的拖拽与下落，做到后台 0 CPU。
  useEffect(() => {
    const apply_window_active = (next_active: boolean): void => {
      set_window_active(next_active);
      if (next_active) return;
      clear_fall_timer();
      drag_ref.current = null;
      set_airborne(GROUNDED_STATE);
    };
    const sync_active = (): void => apply_window_active(!document.hidden && document.hasFocus());
    const on_blur = (): void => apply_window_active(false);
    window.addEventListener("focus", sync_active);
    window.addEventListener("blur", on_blur);
    document.addEventListener("visibilitychange", sync_active);
    return () => {
      window.removeEventListener("focus", sync_active);
      window.removeEventListener("blur", on_blur);
      document.removeEventListener("visibilitychange", sync_active);
    };
  }, []);

  // 将运行完成、导出完成、出错和活跃信号投影到瞬时交互时间窗。
  useEffect(() => {
    const now = Date.now();
    const current = interaction_ref.current;
    let next = current;

    if (any_running || props.attention || props.has_error) {
      next = { ...next, celebrating: false, last_active_at: now };
    }
    if (prev_running_ref.current && !any_running && !props.has_error && !props.attention) {
      next = { ...next, celebrating: true, last_active_at: now };
    }
    if (!prev_error_ref.current && props.has_error) {
      next = {
        ...next,
        celebrating: false,
        error_until: Math.max(next.error_until, now + MASCOT_TIMING.ERROR_DURATION_MS),
        last_active_at: now,
      };
    }
    if (props.celebration_key !== null && props.celebration_key !== prev_celebration_ref.current) {
      next = { ...next, celebrating: true, last_active_at: now };
    }

    prev_running_ref.current = any_running;
    prev_error_ref.current = props.has_error;
    prev_celebration_ref.current = props.celebration_key;

    if (next !== current) {
      interaction_ref.current = next;
      set_tick((value) => value + 1);
    }
  }, [any_running, props.attention, props.has_error, props.celebration_key]);

  const now = Date.now();
  const signals: MascotSignals = {
    agent_running: props.agent_running,
    batch_running,
    attention: props.attention,
    has_error: props.has_error,
  };
  const pose: MascotPose = resolve_mascot_pose(
    signals,
    { ...interaction_ref.current, dragging: airborne.dragging },
    now,
  );
  const animating = props.active && window_active && !reduced_motion;
  const tick_interval = resolve_tick_interval(pose);

  // 按当前姿态节拍推进像素帧，不可见、失焦或减动效时停表。
  useEffect(() => {
    if (!animating) return;
    const timer = window.setInterval(() => {
      set_tick((value) => value + 1);
    }, tick_interval);
    return () => window.clearInterval(timer);
  }, [animating, tick_interval]);

  // 每次节拍、姿态、主题或 DPR 变化时重绘 28×28 像素帧。
  useLayoutEffect(() => {
    const canvas = canvas_ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = Math.max(1, dpr);
    const backing = Math.round(MASCOT_CANVAS_CSS_SIZE * scale);
    if (canvas.width !== backing || canvas.height !== backing) {
      canvas.width = backing;
      canvas.height = backing;
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    draw_lingua_mascot(
      ctx,
      {
        pose,
        tick: reduced_motion ? 0 : tick,
        blink: !reduced_motion && is_blinking_tick(tick),
        bouncing: !reduced_motion && Date.now() < interaction_ref.current.land_until,
      },
      theme,
    );
  }, [pose, tick, theme, dpr, reduced_motion]);

  const max_left = Math.max(0, rail_width - MASCOT_CANVAS_CSS_SIZE);
  const base_left = Math.round(clamp_x_ratio(x_ratio) * max_left);
  const elevated = airborne.dragging || airborne.fall_ms !== null;
  const stroll_offset =
    pose === "stroll" && !elevated && !reduced_motion
      ? resolve_stroll_offset_px(Math.max(0, now - interaction_ref.current.last_active_at))
      : 0;
  const effective_left =
    airborne.left !== null
      ? airborne.left
      : Math.max(0, Math.min(max_left, base_left + stroll_offset));

  /** 结束一次拖拽或点击手势：按结果提交新落点、播放自由落体或触发摸头反馈。 */
  function finish_drag(
    commit_x_ratio: number | null,
    trigger_poke: boolean,
    lift_px: number,
  ): void {
    drag_ref.current = null;
    clear_fall_timer();

    if (commit_x_ratio !== null) {
      const clamped = clamp_x_ratio(commit_x_ratio);
      set_x_ratio(clamped);
      window.localStorage.setItem(X_RATIO_STORAGE_KEY, String(clamped));
      const duration = reduced_motion ? 0 : resolve_fall_duration_ms(lift_px);
      if (duration > 0) {
        // 下落期间维持悬空层级，触地瞬间再触发回弹或高空眩晕。
        set_airborne({ dragging: false, left: null, offset_y: 0, tilt_deg: 0, fall_ms: duration });
        fall_timer_ref.current = window.setTimeout(() => {
          fall_timer_ref.current = null;
          commit_landing(lift_px);
        }, duration);
        set_tick((value) => value + 1);
        return;
      }
      commit_landing(lift_px);
      return;
    }

    set_airborne(GROUNDED_STATE);
    if (trigger_poke) {
      const current_now = Date.now();
      const reaction = resolve_poke_reaction(
        poke_combo_ref.current.count,
        poke_combo_ref.current.at,
        current_now,
      );
      poke_combo_ref.current = { count: reaction.count, at: reaction.at };
      interaction_ref.current = {
        ...interaction_ref.current,
        celebrating: false,
        last_active_at: current_now,
        ...(reaction.kind === "pout"
          ? { happy_until: 0, pout_until: current_now + MASCOT_TIMING.POUT_DURATION_MS }
          : { happy_until: current_now + MASCOT_TIMING.HAPPY_DURATION_MS }),
      };
    } else {
      interaction_ref.current = { ...interaction_ref.current, celebrating: false };
    }
    set_tick((value) => value + 1);
  }

  /** 指针按下时锁定当前屏幕起点与可拎起上界。 */
  function handle_pointer_down(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    clear_fall_timer();
    set_airborne((prev) => (prev.fall_ms === null ? prev : { ...prev, fall_ms: null }));
    const rect = rail_ref.current?.getBoundingClientRect();
    const width = rect?.width ?? rail_width;
    const current_max_left = Math.max(0, width - MASCOT_CANVAS_CSS_SIZE);
    // 散步中途抓起时沿用当前屏幕位置，避免指针按下瞬间跳回基准位。
    const start_left = Math.max(0, Math.min(current_max_left, effective_left));
    // 拎起上限锁在对话页容器顶边以内，绝不拖入标题栏或窗口之外。
    const container_top =
      rail_ref.current?.closest(".agent-page")?.getBoundingClientRect().top ?? 0;
    const max_lift_px = rect
      ? Math.max(
          0,
          Math.floor(rect.top - container_top - MASCOT_CANVAS_CSS_SIZE - LIFT_TOP_MARGIN_PX),
        )
      : 0;
    drag_ref.current = {
      pointer_id: event.pointerId,
      start_client_x: event.clientX,
      start_client_y: event.clientY,
      start_left,
      start_offset_y: airborne.offset_y,
      max_left: current_max_left,
      max_lift_px,
      moved: false,
      last_client_x: event.clientX,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  /** 指针移动超过阈值后进入悬空拖拽态，同步更新位置与惯性倾角。 */
  function handle_pointer_move(event: ReactPointerEvent<HTMLDivElement>): void {
    const session = drag_ref.current;
    if (session === null || session.pointer_id !== event.pointerId) return;
    const delta_x = event.clientX - session.start_client_x;
    const delta_y = event.clientY - session.start_client_y;
    if (!session.moved && Math.hypot(delta_x, delta_y) > MASCOT_TIMING.DRAG_THRESHOLD_PX) {
      session.moved = true;
      interaction_ref.current = { ...interaction_ref.current, last_active_at: Date.now() };
    }
    if (!session.moved) return;
    const step_dx = event.clientX - session.last_client_x;
    session.last_client_x = event.clientX;
    const pos = resolve_drag_position(session, event.clientX, event.clientY);
    const tilt_deg = Math.max(-MAX_TILT_DEG, Math.min(MAX_TILT_DEG, -step_dx * 0.8));
    set_airborne({
      dragging: true,
      left: Math.round(pos.left),
      offset_y: Math.round(pos.offset_y),
      tilt_deg,
      fall_ms: null,
    });
  }

  /** 指针抬起时区分单点摸头与拖拽落点。 */
  function handle_pointer_up(event: ReactPointerEvent<HTMLDivElement>): void {
    const session = drag_ref.current;
    if (session === null || session.pointer_id !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!session.moved) {
      finish_drag(null, true, 0);
      return;
    }
    const pos = resolve_drag_position(session, event.clientX, event.clientY);
    const next_ratio = session.max_left > 0 ? pos.left / session.max_left : x_ratio;
    finish_drag(next_ratio, false, Math.abs(pos.offset_y));
  }

  /** 指针取消或捕获丢失时安全恢复落地态。 */
  function handle_pointer_cancel(): void {
    if (drag_ref.current !== null) {
      finish_drag(null, false, 0);
    }
  }

  const mascot_style: CSSProperties = {
    left: `${effective_left}px`,
    transform:
      airborne.offset_y !== 0 || airborne.tilt_deg !== 0
        ? `translate3d(0, ${airborne.offset_y}px, 0) rotate(${airborne.tilt_deg}deg)`
        : undefined,
    transition:
      airborne.fall_ms !== null
        ? `transform ${airborne.fall_ms}ms ${GRAVITY_FALL_EASING}`
        : undefined,
  };

  const rail_style =
    dock_lift_px > 0 ? ({ "--mascot-dock-lift": `${dock_lift_px}px` } as CSSProperties) : undefined;

  return (
    <div
      ref={rail_ref}
      className="agent-mascot-rail"
      data-docked={props.has_queue && dock_lift_px > 0 ? "queue" : undefined}
      data-elevated={elevated || undefined}
      style={rail_style}
      aria-hidden="true"
    >
      <div
        className="agent-mascot"
        data-dragging={airborne.dragging || undefined}
        data-pose={pose}
        style={mascot_style}
        onPointerDown={handle_pointer_down}
        onPointerMove={handle_pointer_move}
        onPointerUp={handle_pointer_up}
        onPointerCancel={handle_pointer_cancel}
        onLostPointerCapture={handle_pointer_cancel}
      >
        <canvas ref={canvas_ref} className="agent-mascot__canvas" />
      </div>
    </div>
  );
}
