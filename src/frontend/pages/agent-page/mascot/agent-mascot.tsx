import {
  useCallback,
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
import type { LocaleKey } from "@shared/i18n";
import { GITHUB_REPOSITORY_URL } from "@shared/update/release-update";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { AppActionDialog } from "@frontend/widgets/app-alert-dialog";
import { useDevicePixelRatio } from "@frontend/widgets/interactions/use-device-pixel-ratio";
import {
  draw_lingua_mascot,
  MASCOT_CANVAS_CSS_SIZE,
  type MascotTheme,
} from "./lingua-mascot-sprites";
import {
  claim_session_mascot_tip,
  clamp_x_ratio,
  is_blinking_tick,
  MASCOT_TIMING,
  parse_x_ratio,
  pick_mascot_speech_key,
  resolve_bubble_side,
  resolve_fall_duration_ms,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_poke_reaction,
  resolve_stroll_offset_px,
  resolve_tick_interval,
  type MascotInteraction,
  type MascotPose,
  type MascotSignals,
  type MascotSpeech,
  type MascotSpeechKind,
  type MascotTip,
} from "./lingua-mascot-state";
import "./agent-mascot.css";

const X_RATIO_STORAGE_KEY = "lg-agent-mascot-x-ratio"; // 本机停靠横向比例存储键
const STAR_PROMPT_DISMISSED_STORAGE_KEY = "lg-github-star-prompt-dismissed"; // 点星不再提醒本机存储键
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

/** 仅由 ref 持有的交互时间窗与伴随台词（dragging 由 AirborneState 单源维护）。 */
type TimedInteraction = Omit<MascotInteraction, "dragging"> & {
  speech: MascotSpeech | null;
};

/** 桌宠组件接收的会话运行态、布局锚点与功能跳转回调。 */
type AgentMascotProps = Readonly<{
  active: boolean;
  agent_running: boolean;
  chat_running: boolean;
  attention: boolean;
  has_error: boolean;
  has_queue: boolean;
  restoring: boolean;
  search_model_unconfigured: boolean;
  queue_ref?: RefObject<HTMLDivElement | null>;
  completed_round_id: string | null;
  exported_round_id: string | null;
  on_open_model_settings?: () => void;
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
  const { t } = useI18n();
  const activate_external_link = useExternalLink();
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
  const [star_dismissed, set_star_dismissed] = useState<boolean>(
    () => window.localStorage.getItem(STAR_PROMPT_DISMISSED_STORAGE_KEY) === "1",
  ); // 点星提示本机永久关闭偏好
  const [star_dialog_open, set_star_dialog_open] = useState(false); // 点星确认弹窗显隐
  const [active_tip, set_active_tip] = useState<MascotTip | null>(null); // 当前展示的发消息小 Tip
  const [tip_hovered, set_tip_hovered] = useState(false); // 鼠标悬停在小 Tip 气泡上时暂缓倒计时

  const drag_ref = useRef<DragSession | null>(null);
  const fall_timer_ref = useRef<number | null>(null);
  const last_speech_key_ref = useRef<Partial<Record<MascotSpeechKind, LocaleKey>>>({});
  const poke_combo_ref = useRef<{ count: number; at: number }>({ count: 0, at: 0 });
  const interaction_ref = useRef<TimedInteraction>({
    celebrating: false,
    happy_until: 0,
    pout_until: 0,
    dizzy_until: 0,
    error_until: 0,
    land_until: 0,
    last_active_at: Date.now(),
    speech: null,
  });
  const was_agent_running_ref = useRef(props.agent_running); // 记录本轮是否真实运行过，避免历史恢复误触庆祝
  const prev_chat_running_ref = useRef(props.chat_running); // 捕获发消息进入对话运行的上升沿
  const prev_error_ref = useRef(props.has_error);
  const prev_completed_round_ref = useRef<string | null>(props.completed_round_id);
  const prev_exported_round_ref = useRef<string | null>(props.exported_round_id);
  const tip_remaining_ms_ref = useRef<number>(MASCOT_TIMING.TIP_DURATION_MS); // 小 Tip 剩余停留毫秒数

  /** 清理尚未触地的自由落体定时器。 */
  const clear_fall_timer = useCallback((): void => {
    if (fall_timer_ref.current !== null) {
      window.clearTimeout(fall_timer_ref.current);
      fall_timer_ref.current = null;
    }
  }, []);

  /** 收起当前小 Tip 并同步复位悬停状态。 */
  const clear_tip = useCallback((): void => {
    set_active_tip(null);
    set_tip_hovered(false);
  }, []);

  /** 为当前姿态抽取不连续复读的台词，生命周期严格随姿态本身结束。 */
  const pick_speech = useCallback((kind: MascotSpeechKind): MascotSpeech => {
    const key = pick_mascot_speech_key(kind, last_speech_key_ref.current[kind] ?? null);
    last_speech_key_ref.current[kind] = key;
    return { kind, key };
  }, []);

  /** 不再提醒和跳转共用本机设置，关闭窗口后仍生效。 */
  function dismiss_star_permanently(): void {
    window.localStorage.setItem(STAR_PROMPT_DISMISSED_STORAGE_KEY, "1");
    set_star_dismissed(true);
    set_star_dialog_open(false);
  }

  /** 在松手落地或定时触地瞬间统一结算回弹、高空眩晕与活跃时间戳。 */
  function commit_landing(lift_px: number): void {
    const land_now = Date.now();
    const is_dizzy = lift_px >= MASCOT_TIMING.DIZZY_LIFT_THRESHOLD_PX;
    const dizzy_until = is_dizzy
      ? land_now + MASCOT_TIMING.DIZZY_DURATION_MS
      : interaction_ref.current.dizzy_until;
    interaction_ref.current = {
      ...interaction_ref.current,
      celebrating: false,
      dizzy_until,
      land_until: land_now + MASCOT_TIMING.LAND_BOUNCE_MS,
      last_active_at: land_now,
      ...(is_dizzy ? { speech: pick_speech("dizzy") } : {}),
    };
    set_airborne(GROUNDED_STATE);
    set_tick((value) => value + 1);
  }

  // 卸载时回收可能尚未触地的自由落体定时器。
  useEffect(() => () => clear_fall_timer(), [clear_fall_timer]);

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
  }, [clear_fall_timer]);

  // 将轮次成功、导出完成、出错和活跃信号投影到瞬时交互与庆祝气泡。
  useEffect(() => {
    const now = Date.now();
    const current = interaction_ref.current;
    let next = current;

    if (props.agent_running) {
      was_agent_running_ref.current = true;
    }
    const round_completed =
      was_agent_running_ref.current &&
      !props.agent_running &&
      !props.has_error &&
      !props.attention &&
      props.completed_round_id !== null &&
      props.completed_round_id !== prev_completed_round_ref.current;
    if (!props.agent_running) {
      was_agent_running_ref.current = false;
    }

    const export_changed = props.exported_round_id !== prev_exported_round_ref.current;
    if (export_changed) {
      // 换到新导出轮次时关闭上一轮可能仍打开的点星弹窗。
      set_star_dialog_open(false);
    }
    const export_completed = export_changed && props.exported_round_id !== null && !props.restoring;

    if (any_running || props.attention || props.has_error) {
      next = { ...next, celebrating: false, last_active_at: now };
    }
    if (!prev_error_ref.current && props.has_error) {
      next = {
        ...next,
        celebrating: false,
        error_until: Math.max(next.error_until, now + MASCOT_TIMING.ERROR_DURATION_MS),
        last_active_at: now,
      };
    }
    if (
      (round_completed || export_completed) &&
      !any_running &&
      !props.has_error &&
      !props.attention
    ) {
      next = {
        ...next,
        celebrating: true,
        speech: pick_speech("celebrate"),
        last_active_at: now,
      };
    }

    prev_error_ref.current = props.has_error;
    prev_completed_round_ref.current = props.completed_round_id;
    prev_exported_round_ref.current = props.exported_round_id;

    if (next !== current) {
      interaction_ref.current = next;
      set_tick((value) => value + 1);
    }
  }, [
    any_running,
    props.agent_running,
    props.attention,
    props.has_error,
    props.restoring,
    props.completed_round_id,
    props.exported_round_id,
    pick_speech,
  ]);

  // 每次发消息进入对话运行时随机认领一条尚未展示的实用小 Tip，待决策、出错或条件失效时及时收起。
  useEffect(() => {
    if (props.restoring) {
      prev_chat_running_ref.current = props.chat_running;
      return;
    }
    const chat_started =
      props.active &&
      props.chat_running &&
      !prev_chat_running_ref.current &&
      !props.attention &&
      !props.has_error;
    prev_chat_running_ref.current = props.chat_running;

    if (chat_started) {
      const claimed = claim_session_mascot_tip({
        search_model_unconfigured: props.search_model_unconfigured,
      });
      if (claimed !== null) {
        tip_remaining_ms_ref.current = MASCOT_TIMING.TIP_DURATION_MS;
        set_tip_hovered(false);
        set_active_tip(claimed);
      }
      return;
    }

    if (props.attention || props.has_error) {
      clear_tip();
      return;
    }

    if (!props.search_model_unconfigured) {
      set_active_tip((prev) => (prev?.id === "search_model" ? null : prev));
    }
  }, [
    props.active,
    props.chat_running,
    props.restoring,
    props.attention,
    props.has_error,
    props.search_model_unconfigured,
    clear_tip,
  ]);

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
  const elevated = airborne.dragging || airborne.fall_ms !== null;
  const show_star =
    props.exported_round_id !== null &&
    !star_dismissed &&
    !any_running &&
    !props.attention &&
    !props.has_error; // 仅在已导出且空闲无打扰时允许挂出点星气泡
  const bubble = resolve_mascot_bubble({
    pose,
    interaction: interaction_ref.current,
    speech: interaction_ref.current.speech,
    show_star,
    active_tip,
    elevated,
    now,
  });
  const tip_paused = bubble?.kind === "tip" && tip_hovered; // 小 Tip 被高优先级气泡顶掉时不冻结倒计时

  // 小 Tip 默认停留 10 秒自动消失，仅在当前可见且鼠标悬停期间暂停倒计时。
  useEffect(() => {
    if (active_tip === null || tip_paused) return;
    const started_at = Date.now();
    const delay = Math.max(1_000, tip_remaining_ms_ref.current);
    const timer = window.setTimeout(clear_tip, delay);
    return () => {
      window.clearTimeout(timer);
      tip_remaining_ms_ref.current = Math.max(
        0,
        tip_remaining_ms_ref.current - (Date.now() - started_at),
      );
    };
  }, [active_tip, tip_paused, clear_tip]);

  const animating = props.active && window_active && !reduced_motion;
  const tick_interval = resolve_tick_interval(pose);
  const next_expiry = [
    interaction_ref.current.dizzy_until,
    interaction_ref.current.pout_until,
    interaction_ref.current.happy_until,
    interaction_ref.current.error_until,
  ]
    .filter((until) => until > now)
    .reduce((min, until) => Math.min(min, until), Number.POSITIVE_INFINITY);

  // 按当前姿态节拍推进像素帧，不可见、失焦或减动效时停表。
  useEffect(() => {
    if (!animating) return;
    const timer = window.setInterval(() => {
      set_tick((value) => value + 1);
    }, tick_interval);
    return () => window.clearInterval(timer);
  }, [animating, tick_interval]);

  // 减动效或非聚焦停表期间，仍按临时期限精准唤醒一次以同步退出姿态与气泡。
  useEffect(() => {
    if (animating || !props.active || !Number.isFinite(next_expiry)) return;
    const timer = window.setTimeout(
      () => set_tick((value) => value + 1),
      Math.max(0, next_expiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [animating, props.active, next_expiry]);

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
        speech: pick_speech(reaction.kind),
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
  const bubble_side = resolve_bubble_side(effective_left, max_left);
  const bubble_anchor_style = {
    "--mascot-anchor-x": `${effective_left + MASCOT_CANVAS_CSS_SIZE / 2}px`,
  } as CSSProperties;

  return (
    <>
      <div
        ref={rail_ref}
        className="agent-mascot-rail"
        data-docked={props.has_queue && dock_lift_px > 0 ? "queue" : undefined}
        data-elevated={elevated || undefined}
        style={rail_style}
      >
        {bubble !== null ? (
          <div
            className="agent-mascot-bubble-anchor"
            data-side={bubble_side}
            style={bubble_anchor_style}
          >
            {bubble.kind === "star" ? (
              <button
                type="button"
                className="agent-mascot-bubble agent-mascot-bubble--action"
                onClick={() => set_star_dialog_open(true)}
              >
                {bubble.speech_key !== null ? (
                  <span className="agent-mascot-bubble__line">{t(bubble.speech_key)}</span>
                ) : null}
                <span className="agent-mascot-bubble__action">
                  {t("agent_page.star_prompt.action")}
                </span>
              </button>
            ) : bubble.kind === "tip" ? (
              <button
                type="button"
                className="agent-mascot-bubble agent-mascot-bubble--tip"
                onClick={() => {
                  clear_tip();
                  props.on_open_model_settings?.();
                }}
                onPointerEnter={() => set_tip_hovered(true)}
                onPointerLeave={() => set_tip_hovered(false)}
              >
                <span className="agent-mascot-bubble__line">{t(bubble.tip.key)}</span>
              </button>
            ) : (
              <div className="agent-mascot-bubble" aria-hidden="true">
                <span className="agent-mascot-bubble__line">{t(bubble.speech_key)}</span>
              </div>
            )}
          </div>
        ) : null}
        <div
          className="agent-mascot"
          data-dragging={airborne.dragging || undefined}
          data-pose={pose}
          style={mascot_style}
          aria-hidden="true"
          onPointerDown={handle_pointer_down}
          onPointerMove={handle_pointer_move}
          onPointerUp={handle_pointer_up}
          onPointerCancel={handle_pointer_cancel}
          onLostPointerCapture={handle_pointer_cancel}
        >
          <canvas ref={canvas_ref} className="agent-mascot__canvas" />
        </div>
      </div>
      {!star_dismissed && props.exported_round_id !== null ? (
        <AppActionDialog
          open={star_dialog_open}
          description={t("agent_page.star_prompt.description")}
          secondaryAction={{
            label: t("agent_page.star_prompt.never_remind"),
            onSelect: dismiss_star_permanently,
          }}
          primaryAction={{
            label: t("agent_page.star_prompt.open_github"),
            onSelect: () => {
              dismiss_star_permanently();
              void activate_external_link(GITHUB_REPOSITORY_URL);
            },
          }}
          onClose={() => set_star_dialog_open(false)}
        />
      ) : null}
    </>
  );
}
