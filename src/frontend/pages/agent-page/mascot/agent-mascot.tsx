import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { GITHUB_REPOSITORY_URL } from "@shared/update/release-update";
import { useAppearance } from "@frontend/app/appearance/appearance-context";
import { useExternalLink } from "@frontend/app/desktop/use-external-link";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useBatchTaskSession } from "@frontend/app/session/batch-task/batch-task-session-context";
import { AppActionDialog } from "@frontend/widgets/app-alert-dialog";
import { useDevicePixelRatio } from "@frontend/widgets/interactions/use-device-pixel-ratio";
import {
  resolve_mascot_frame,
  resolve_mascot_hop_frame,
  resolve_mascot_layers,
  type MascotHopFrame,
} from "./lingua-mascot-animation";
import {
  draw_lingua_mascot,
  MASCOT_CANVAS_CSS_SIZE,
  SEAT_OFFSET_PX,
  type MascotTheme,
} from "./lingua-mascot-art";
import {
  clamp_mascot_tilt,
  create_mascot_flight,
  create_mascot_hop,
  estimate_throw_velocity,
  MASCOT_PHYSICS,
  record_velocity_sample,
  resolve_drag_floor_y,
  resolve_ground_y,
  resolve_landing_impact,
  resolve_settled_left,
  resolve_step_hop_target,
  resolve_valid_left_ranges,
  step_mascot_flight,
  type MascotFlightBounds,
  type MascotFlightState,
  type MascotLandingImpact,
  type MascotLeftRange,
  type MascotPlatform,
  type PointerVelocitySample,
} from "./lingua-mascot-physics";
import {
  catch_up_mascot_routine,
  claim_session_mascot_tip,
  clamp_x_ratio,
  commit_session_poke,
  MASCOT_TIMING,
  parse_x_ratio,
  pick_session_speech,
  read_mascot_session_runtime,
  read_session_tip_remaining_ms,
  resolve_bubble_side,
  resolve_mascot_activity,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_mascot_stance,
  resolve_tick_interval,
  resume_mascot_routine,
  settle_routine_walk,
  step_mascot_routine,
  step_work_speech,
  subscribe_mascot_session,
  update_mascot_session_runtime,
  write_session_tip_remaining_ms,
  type MascotDirection,
  type MascotPose,
  type MascotRuntimeSnapshot,
  type MascotTipContext,
  type MascotTipId,
} from "./lingua-mascot-state";
import "./agent-mascot.css";

const X_RATIO_STORAGE_KEY = "lg-agent-mascot-x-ratio"; // 本机停靠横向比例存储键
const STAR_PROMPT_DISMISSED_STORAGE_KEY = "lg-github-star-prompt-dismissed"; // 点星不再提醒本机存储键
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"; // 系统减动效媒体查询
const LIFT_TOP_MARGIN_PX = 8; // 拎起与跳跃时距离对话页容器顶边的安全留白
// 仅观测对话页私有的状态卡片与输入队列，不耦合通用 features 组件。
const MASCOT_PLATFORM_SELECTOR = ".agent-doing, .agent-translation-status, .agent-input-queue";
const EMPTY_PLATFORMS: readonly MascotPlatform[] = Object.freeze([]); // 无平台时复用稳定引用，避免无效重渲染

/** 读取本机存储的初始停靠比例，供应用会话快照首次惰性初始化。 */
function read_stored_x_ratio(): number {
  return parse_x_ratio(window.localStorage.getItem(X_RATIO_STORAGE_KEY));
}

/** 读取跨工程共享的灵瓜娘会话快照，供 useSyncExternalStore 消费。 */
function read_session_snapshot(): MascotRuntimeSnapshot {
  return read_mascot_session_runtime(read_stored_x_ratio);
}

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

/** 一次指针拖拽会话的起点、活动盒边界与速度采样队列。 */
type DragSession = {
  pointer_id: number;
  start_client_x: number;
  start_client_y: number;
  start_left: number; // 按下瞬间桌宠在横轨上的基准位
  start_offset_y: number; // 按下瞬间桌宠的竖直偏移（相对操作区顶边，≤ 0）
  bounds: MascotFlightBounds; // 本次拖拽与后续飞行的合法活动盒边界
  moved: boolean; // 是否已超过点击阈值进入拖拽态
  last_left: number; // 上一帧钳制后的真实横轨坐标，用于柔和倾角
  samples: PointerVelocitySample[]; // 近期真实坐标轨迹，供松手估算初速度
};

/** 空中物理动画模式：用户抛掷飞行或自主跨阶跳跃。 */
type FlightMode = Readonly<{ mode: "flying" } | { mode: "hopping"; direction: MascotDirection }>;

/** 跨阶方向取起跳时的步向，整段飞行与落地共用，不受空中速度变化影响。 */
type MotionState = Readonly<
  ((FlightMode & { hop: MascotHopFrame | null }) | { mode: "grounded" | "dragging" }) & {
    left: number | null; // 运动接管期的横轨像素位，落地后为 null
    offset_y: number; // 运动接管期相对操作区顶边的竖直偏移（≤ 0）
    tilt_deg: number; // 当前惯性倾角（deg）
  }
>;

/** 将连续飞行或自主跳跃态投影为组件渲染快照（自主跳台阶不歪斜机身）。 */
function to_motion_snapshot(
  flight: MascotFlightState,
  movement: FlightMode,
  on_ground: boolean,
): MotionState {
  return {
    ...movement,
    hop: movement.mode === "hopping" ? resolve_mascot_hop_frame(flight.vy, on_ground) : null,
    left: Math.round(flight.left),
    offset_y: Math.round(flight.offset_y),
    tilt_deg:
      movement.mode === "flying"
        ? clamp_mascot_tilt(-flight.vx * MASCOT_PHYSICS.FLIGHT_TILT_FACTOR)
        : 0,
  };
}

/** 记录上次站位，用来区分主动跨阶、脚下平台变化和横轨缩放。 */
type GroundedAnchor = Readonly<{
  left: number;
  y: number;
  rail_width: number;
}>;

/** 桌宠平稳踩在支撑面时的默认运动态（纵坐标直接由当前平台轮廓推导）。 */
const GROUNDED_STATE: MotionState = Object.freeze({
  mode: "grounded",
  left: null,
  offset_y: 0,
  tilt_deg: 0,
});

/** 桌宠组件接收的会话运行态、状态区地形锚点与功能跳转回调。 */
type AgentMascotProps = Readonly<{
  active: boolean;
  agent_running: boolean;
  chat_running: boolean;
  attention: boolean;
  has_error: boolean;
  restoring: boolean;
  tip_context: MascotTipContext;
  status_zone_ref?: RefObject<HTMLDivElement | null>;
  completed_round_id: string | null;
  exported_round_id: string | null;
  on_open_model_settings?: () => void;
}>;

/** 测量当前横轨宽度与距对话页顶边的合法活动盒边界。 */
function measure_flight_bounds(
  rail: HTMLDivElement | null,
  fallback_width: number,
): MascotFlightBounds {
  const rect = rail?.getBoundingClientRect();
  const width = rect && rect.width > 0 ? rect.width : fallback_width;
  const max_left = Math.max(0, width - MASCOT_CANVAS_CSS_SIZE);
  // 拎起与跳跃顶界锁在对话页容器顶边以内，绝不越入标题栏或窗口之外。
  const container_top = rail?.closest(".agent-page")?.getBoundingClientRect().top ?? 0;
  const max_lift_px = rect
    ? Math.max(
        0,
        Math.floor(rect.top - container_top - MASCOT_CANVAS_CSS_SIZE - LIFT_TOP_MARGIN_PX),
      )
    : 0;
  return { max_left, max_lift_px };
}

/** 将状态区内的实体卡片投影到横轨坐标系，返回可见台阶列表；过渡中返回 null 跳过采样。 */
function measure_status_platforms(
  rail: HTMLDivElement,
  status_zone: HTMLDivElement,
): readonly MascotPlatform[] | null {
  if (rail.closest("[data-transitioning]") !== null) return null;
  const rail_rect = rail.getBoundingClientRect();
  const zone_rect = status_zone.getBoundingClientRect();
  if (rail_rect.width <= 0 || zone_rect.height <= 0) return EMPTY_PLATFORMS;

  const platforms: MascotPlatform[] = [];
  for (const element of status_zone.querySelectorAll<HTMLElement>(MASCOT_PLATFORM_SELECTOR)) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const left = Math.max(0, Math.round(rect.left - rail_rect.left));
    const right = Math.min(Math.round(rail_rect.width), Math.round(rect.right - rail_rect.left));
    const top_y = Math.round(rect.top - rail_rect.top);
    if (right > left && top_y < 0) {
      platforms.push({ left, right, top_y });
    }
  }
  return platforms.length > 0 ? platforms : EMPTY_PLATFORMS;
}

/** 比较两份平台列表的整数坐标是否完全一致，避免布局观察产生无效重渲染。 */
function are_platforms_equal(
  prev: readonly MascotPlatform[],
  next: readonly MascotPlatform[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.left !== b.left || a.right !== b.right || a.top_y !== b.top_y) return false;
  }
  return true;
}

/** 拖拽时限制横向行程，并让整张画布避开卡片。 */
function resolve_drag_position(
  session: DragSession,
  client_x: number,
  client_y: number,
  platforms: readonly MascotPlatform[],
): Readonly<{ left: number; offset_y: number }> {
  const left = Math.max(
    0,
    Math.min(session.bounds.max_left, session.start_left + (client_x - session.start_client_x)),
  );
  const floor_y = resolve_drag_floor_y(left, platforms);
  const offset_y = Math.max(
    -session.bounds.max_lift_px,
    Math.min(floor_y, session.start_offset_y + (client_y - session.start_client_y)),
  );
  return { left, offset_y };
}

/**
 * 挂在 Agent 操作区顶边的像素灵瓜娘桌宠。
 * 将状态区卡片投影为同一 2D 平面的单向台阶，并与应用会话共享本体位置、节律与情绪，
 * 切换工程或页面重挂载时无缝衔接，同时独立订阅批量任务与主题，避免引发整页重渲染。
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
  const activity = resolve_mascot_activity({
    agent_running: props.agent_running,
    batch_running,
    attention: props.attention,
    has_error: props.has_error,
  });

  const rail_ref = useRef<HTMLDivElement>(null);
  const canvas_ref = useRef<HTMLCanvasElement>(null);
  const [rail_width, set_rail_width] = useState(0); // 横轨实时宽度，用于比例定位
  const [platforms, set_platforms] = useState<readonly MascotPlatform[]>(EMPTY_PLATFORMS); // 状态区投影出的当前平台列表
  const [motion, set_motion] = useState<MotionState>(GROUNDED_STATE); // 拖拽、抛掷与自主跨阶期间的瞬时运动态
  const [page_visible, set_page_visible] = useState<boolean>(() => !document.hidden); // 仅隐藏页停表，窗口失焦但可见时正常动画
  const runtime = useSyncExternalStore(subscribe_mascot_session, read_session_snapshot); // 应用会话内唯一共享运行态快照
  const [hovered_tip_id, set_hovered_tip_id] = useState<MascotTipId | null>(null); // 当前鼠标悬停的小 Tip 标识，换条或卸载自然失效
  const [star_dismissed, set_star_dismissed] = useState<boolean>(
    () => window.localStorage.getItem(STAR_PROMPT_DISMISSED_STORAGE_KEY) === "1",
  ); // 点星提示本机永久关闭偏好
  const [star_dialog_round_id, set_star_dialog_round_id] = useState<string | null>(null); // 当前打开点星弹窗绑定的导出轮次，换轮自动关闭
  const star_dialog_open =
    props.exported_round_id !== null && star_dialog_round_id === props.exported_round_id;

  const drag_ref = useRef<DragSession | null>(null); // 当前进行中的拖拽会话
  const flight_raf_ref = useRef<number | null>(null); // 进行中的抛物线/自主跳跃动画帧句柄
  const platforms_ref = useRef<readonly MascotPlatform[]>(EMPTY_PLATFORMS); // 供物理帧与事件回调读取最新平台轮廓
  const motion_mode_ref = useRef<MotionState["mode"]>("grounded"); // 同步镜像，避免定时器与动画帧竞态
  const grounded_anchor_ref = useRef<GroundedAnchor | null>(null); // 上次平稳站立锚点，仅属当前挂载视口，切工程首帧静默对齐
  const live_position_ref = useRef({
    mode: "grounded" as MotionState["mode"],
    effective_left: 0,
    max_left: 0,
    valid_ranges: [] as readonly MascotLeftRange[],
  }); // 卸载和定时步态共用最新横轨快照，平台变化无需重启计时器。
  // 以下边沿检测引用严格隔离在挂载实例内，防止切工程或恢复会话时误触庆祝或报错。
  const was_agent_running_ref = useRef(props.agent_running);
  const prev_chat_running_ref = useRef(props.chat_running);
  const prev_error_ref = useRef(props.has_error);
  const settled_completed_round_ref = useRef<string | null>(props.completed_round_id); // 仅在非运行态更新的完成轮次基线，防后端分帧推送提前消费

  /** 更新运动渲染态并同步写入镜像引用，避免 rAF 与定时器读取陈旧模式。 */
  const apply_motion = useCallback((next: MotionState): void => {
    motion_mode_ref.current = next.mode;
    set_motion(next);
  }, []);

  /** 取消进行中的飞行或自主跳跃动画帧。 */
  const cancel_flight = useCallback((): void => {
    if (flight_raf_ref.current !== null) {
      window.cancelAnimationFrame(flight_raf_ref.current);
      flight_raf_ref.current = null;
    }
  }, []);

  /** 收起当前小 Tip。 */
  const clear_tip = useCallback((): void => {
    update_mascot_session_runtime((current) =>
      current.active_tip === null ? current : { ...current, active_tip: null },
    );
  }, []);

  /** 永久关闭本机点星提示，同时结束庆祝态并刷新活跃时钟，避免退出庆祝后立即入睡。 */
  function dismiss_star_permanently(): void {
    const now = Date.now();
    window.localStorage.setItem(STAR_PROMPT_DISMISSED_STORAGE_KEY, "1");
    set_star_dismissed(true);
    set_star_dialog_round_id(null);
    update_mascot_session_runtime((current) => ({
      ...current,
      tick: current.tick + 1,
      now,
      interaction: {
        ...current.interaction,
        celebration: null,
        last_active_at: now,
        routine: null,
      },
    }));
  }

  /** 两种落地共用位置和缓冲。只有用户抛放才记录停靠偏好、打断日常并按冲击反馈。 */
  const commit_landing = useCallback(
    (
      left: number,
      max_left: number,
      landing: { impact: MascotLandingImpact } | { direction: MascotDirection },
    ): void => {
      const ratio = max_left > 0 ? clamp_x_ratio(left / max_left) : null;
      const now = Date.now();
      const user_drop = "impact" in landing;
      if (user_drop && ratio !== null) {
        window.localStorage.setItem(X_RATIO_STORAGE_KEY, String(ratio));
      }
      const reaction =
        user_drop && landing.impact === "dizzy"
          ? {
              dizzy_until: now + MASCOT_TIMING.DIZZY_DURATION_MS,
              speech: pick_session_speech("dizzy"),
            }
          : user_drop && landing.impact === "bump"
            ? {
                pout_until: now + MASCOT_TIMING.POUT_DURATION_MS,
                speech: pick_session_speech("bump"),
              }
            : {};
      grounded_anchor_ref.current = null; // 下一次量测直接对齐落点，避免把空中位移当成新一步。
      update_mascot_session_runtime((current) => {
        const x_ratio = ratio ?? current.x_ratio;
        const interaction = current.interaction;
        return {
          ...current,
          tick: current.tick + 1,
          now,
          x_ratio,
          interaction: {
            ...interaction,
            landed_at: now,
            routine: user_drop
              ? null
              : resume_mascot_routine(interaction.routine, x_ratio, landing.direction, now),
            ...(user_drop ? { celebration: null, last_active_at: now, ...reaction } : {}),
          },
        };
      });
      apply_motion(GROUNDED_STATE);
    },
    [apply_motion],
  );

  /** 用户抛掷和自主跨阶共用逐帧物理模拟，停稳后停止请求动画帧。 */
  const start_motion = useCallback(
    (initial: MascotFlightState, bounds: MascotFlightBounds, movement: FlightMode): void => {
      cancel_flight();
      let flight = initial;
      let last_frame_at = performance.now();
      apply_motion(to_motion_snapshot(flight, movement, false));

      // 每帧读取最新的平台，跨阶方向则始终沿用起跳时的步向。
      const step = (frame_now: number): void => {
        const dt_ms = Math.max(0, frame_now - last_frame_at);
        last_frame_at = frame_now;
        const result = step_mascot_flight(flight, dt_ms, bounds, platforms_ref.current);
        if (result.landed) {
          flight_raf_ref.current = null;
          commit_landing(
            result.state.left,
            bounds.max_left,
            movement.mode === "hopping"
              ? movement
              : { impact: resolve_landing_impact(result.state.max_impact, result.state.hit_wall) },
          );
          return;
        }
        flight = result.state;
        apply_motion(to_motion_snapshot(flight, movement, result.on_ground));
        flight_raf_ref.current = window.requestAnimationFrame(step);
      };

      flight_raf_ref.current = window.requestAnimationFrame(step);
    },
    [apply_motion, cancel_flight, commit_landing],
  );

  /** 卸载或隐藏时若处于拖拽、飞行或跨阶中途，把当下横坐标落回会话态避免闪回起点。 */
  const settle_airborne_position = useCallback((): void => {
    const live = live_position_ref.current;
    if (live.mode === "grounded" || live.max_left <= 0) return;
    const settled_ratio = clamp_x_ratio(live.effective_left / live.max_left);
    update_mascot_session_runtime((current) =>
      current.x_ratio === settled_ratio ? current : { ...current, x_ratio: settled_ratio },
    );
  }, []);

  // 卸载时回收动画帧并落回未完成的悬空坐标。
  useEffect(
    () => () => {
      cancel_flight();
      settle_airborne_position();
    },
    [cancel_flight, settle_airborne_position],
  );

  // 监测横轨宽度变化，窗口或侧栏缩放时按比例保持安全位置。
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

  // 统一观测状态区内的实体卡片（状态条、批量进度条、输入队列），投影为 2D 单向平台列表。
  useLayoutEffect(() => {
    const rail = rail_ref.current;
    const status_zone = props.status_zone_ref?.current;
    const commit_platforms = (next: readonly MascotPlatform[]): void => {
      platforms_ref.current = next;
      set_platforms((current) => (are_platforms_equal(current, next) ? current : next));
    };
    if (!rail || !status_zone || props.attention) {
      commit_platforms(EMPTY_PLATFORMS);
      return;
    }

    const sync_platforms = (): void => {
      const measured = measure_status_platforms(rail, status_zone);
      if (measured !== null) {
        commit_platforms(measured);
      }
    };

    sync_platforms();
    const resize_observer = new ResizeObserver(sync_platforms);
    resize_observer.observe(rail);
    resize_observer.observe(status_zone);
    const mutation_observer = new MutationObserver(sync_platforms);
    mutation_observer.observe(status_zone, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    // 决策卡片收尾移除 data-transitioning 时未必再触发尺寸变化，显式监听以立即同步最终平台。
    const bottom_region = rail.closest<HTMLElement>(".agent-page__bottom-region");
    if (bottom_region) {
      mutation_observer.observe(bottom_region, {
        attributes: true,
        attributeFilter: ["data-transitioning"],
      });
    }
    return () => {
      mutation_observer.disconnect();
      resize_observer.disconnect();
    };
  }, [props.attention, props.status_zone_ref]);

  // 失焦只中止用户拖放，隐藏还要停表并取消自主跳跃。
  useEffect(() => {
    // 失焦可能丢失指针释放事件，避免桌宠一直悬空。
    const abort_user_motion = (): void => {
      if (
        drag_ref.current === null &&
        motion_mode_ref.current !== "dragging" &&
        motion_mode_ref.current !== "flying"
      ) {
        return;
      }
      cancel_flight();
      drag_ref.current = null;
      apply_motion(GROUNDED_STATE);
    };
    // 隐藏时保留散步目标，恢复后从停下的位置续走。
    const on_visibility_change = (): void => {
      const visible = !document.hidden;
      set_page_visible(visible);
      if (visible) return;
      cancel_flight();
      drag_ref.current = null;
      settle_airborne_position();
      grounded_anchor_ref.current = null;
      if (motion_mode_ref.current !== "grounded") {
        apply_motion(GROUNDED_STATE);
      }
    };
    window.addEventListener("blur", abort_user_motion);
    document.addEventListener("visibilitychange", on_visibility_change);
    return () => {
      window.removeEventListener("blur", abort_user_motion);
      document.removeEventListener("visibilitychange", on_visibility_change);
    };
  }, [apply_motion, cancel_flight, settle_airborne_position]);

  // 首次绘制前同步外部运行态与边沿事件：运行中不提前消费新成功轮次，避免后端分帧推送漏触庆祝。
  useLayoutEffect(() => {
    const now = Date.now();
    const round_completed =
      was_agent_running_ref.current &&
      !props.agent_running &&
      !props.restoring &&
      props.completed_round_id !== null &&
      props.completed_round_id !== settled_completed_round_ref.current;
    was_agent_running_ref.current = props.agent_running;
    if (!props.agent_running) {
      settled_completed_round_ref.current = props.completed_round_id;
    }

    const error_entered = !prev_error_ref.current && props.has_error;
    const chat_started =
      !props.restoring &&
      props.active &&
      props.chat_running &&
      !prev_chat_running_ref.current &&
      !props.attention &&
      !props.has_error;

    prev_error_ref.current = props.has_error;
    prev_chat_running_ref.current = props.chat_running;

    const claimed_tip = chat_started ? claim_session_mascot_tip(props.tip_context) : null;
    const celebrate_now = round_completed && activity === "idle";
    const celebration = celebrate_now ? pick_session_speech("celebrate").key : null;
    const working = activity === "working";

    update_mascot_session_runtime((snapshot) => {
      const current = snapshot.interaction;
      const reset_celebration = activity !== "idle" || celebration !== null;
      // 长任务结束或切到空闲工程时，从离开忙碌态的这一刻重新计算入睡时间。
      const refresh_active_at = reset_celebration || snapshot.activity !== "idle";
      const next_routine =
        celebration !== null
          ? null
          : activity === "attention" || activity === "error"
            ? settle_routine_walk(current.routine, now)
            : current.routine;
      const next = {
        ...current,
        work_speech_at: working ? current.work_speech_at : 0,
        work_speech_until: working ? current.work_speech_until : 0,
        error_until: error_entered ? now + MASCOT_TIMING.ERROR_DURATION_MS : current.error_until,
        celebration: reset_celebration ? celebration : current.celebration,
        last_active_at: refresh_active_at ? now : current.last_active_at,
        routine: next_routine,
      };

      const tip_invalid =
        snapshot.active_tip !== null &&
        (props.attention || props.has_error || !props.tip_context[snapshot.active_tip.id]);
      const next_tip = claimed_tip ?? (tip_invalid ? null : snapshot.active_tip);

      return {
        ...snapshot,
        activity,
        tick: refresh_active_at ? snapshot.tick + 1 : snapshot.tick,
        now,
        interaction: next,
        active_tip: next_tip,
      };
    });
  }, [
    activity,
    props.active,
    props.agent_running,
    props.chat_running,
    props.attention,
    props.has_error,
    props.restoring,
    props.completed_round_id,
    props.tip_context,
  ]);

  const { now, x_ratio, interaction, active_tip } = runtime;
  const user_airborne = motion.mode === "dragging" || motion.mode === "flying";
  const show_star = props.exported_round_id !== null && !star_dismissed && activity === "idle"; // 未消掉的导出点星与庆祝态绑定，仅在空闲无打扰时生效
  const pose: MascotPose = resolve_mascot_pose(activity, interaction, now, {
    dragging: user_airborne,
    show_star,
  });
  // 跨阶位置逐帧刷新。只依赖方向和共用的姿势帧，避免每次位移都重绘画布。
  const hopping = motion.mode === "hopping" && !reduced_motion;
  const direction = hopping ? motion.direction : null;
  const hop = hopping ? motion.hop : null;
  const frame = useMemo(() => {
    const stance = resolve_mascot_stance(
      pose,
      reduced_motion ? null : runtime.interaction.routine,
      runtime.x_ratio,
      runtime.now,
      direction,
    );
    return resolve_mascot_frame(
      pose,
      stance.kind === "jump" ? { ...stance, hop } : stance,
      runtime,
      reduced_motion,
    );
  }, [pose, runtime, reduced_motion, direction, hop]);
  const { stance } = frame;
  const bubble = resolve_mascot_bubble({
    pose,
    interaction,
    show_star,
    active_tip,
    now,
  });
  const tip_paused = bubble?.kind === "tip" && hovered_tip_id === bubble.tip.id; // 小 Tip 被高优先级气泡顶掉时不冻结倒计时

  // 小 Tip 默认停留 10 秒自动消失，卸载时把剩余毫秒存回会话态以便切工程无缝续播。
  useEffect(() => {
    if (active_tip === null || tip_paused) return;
    const started_at = Date.now();
    const initial_remaining = read_session_tip_remaining_ms();
    const timer = window.setTimeout(clear_tip, Math.max(0, initial_remaining));
    return () => {
      window.clearTimeout(timer);
      write_session_tip_remaining_ms(initial_remaining - (Date.now() - started_at));
    };
  }, [active_tip, tip_paused, clear_tip]);

  const animating = props.active && page_visible && !reduced_motion;
  const tick_interval = resolve_tick_interval(pose);
  const max_left = Math.max(0, rail_width - MASCOT_CANVAS_CSS_SIZE); // 横轨可移动最大左偏移（px）
  const valid_ranges = useMemo(
    () => resolve_valid_left_ranges(max_left, platforms),
    [max_left, platforms],
  );
  const raw_left = Math.min(max_left, Math.round(x_ratio * max_left)); // 横轨宽度可能含小数。
  const effective_left =
    motion.left ?? resolve_settled_left(raw_left, max_left, platforms, valid_ranges);
  const current_ground_y = resolve_ground_y(effective_left, platforms);
  const effective_offset_y = motion.mode === "grounded" ? current_ground_y : motion.offset_y;

  // 在绘制前区分主动跨阶与脚下平台升降。首次定位和横轨缩放只校正站位。
  useLayoutEffect(() => {
    live_position_ref.current = { mode: motion.mode, effective_left, max_left, valid_ranges };
    if (motion.mode !== "grounded" || max_left <= 0) return;

    const prev = grounded_anchor_ref.current;
    grounded_anchor_ref.current = { left: effective_left, y: current_ground_y, rail_width };
    const blocked = raw_left !== effective_left;
    let target = effective_left;
    let stop_walk = false;
    if (prev && prev.rail_width === rail_width) {
      const direction = raw_left === prev.left ? 0 : raw_left > prev.left ? 1 : -1;
      const height_changed = prev.y !== current_ground_y;
      const crossing = direction !== 0 && (blocked || height_changed);
      if (crossing) {
        const next = resolve_step_hop_target(prev.left, direction, valid_ranges);
        stop_walk = next === null;
        target = next ?? prev.left;
      }
      if ((crossing || height_changed) && !stop_walk && animating && !props.attention) {
        const bounds = measure_flight_bounds(rail_ref.current, rail_width);
        const hop = create_mascot_hop({
          from_left: prev.left,
          from_y: prev.y,
          target_left: target,
          target_y: resolve_ground_y(target, platforms),
          bounds,
        });
        start_motion(hop, bounds, { mode: "hopping", direction });
        return;
      }
    }

    // 校正只写入会话。同步锚点，避免下一帧把校正误判为反向迈步。
    if (target === raw_left && !stop_walk) return;
    grounded_anchor_ref.current = {
      left: target,
      y: resolve_ground_y(target, platforms),
      rail_width,
    };
    update_mascot_session_runtime((current) => ({
      ...current,
      x_ratio: target / max_left,
      interaction: stop_walk
        ? {
            ...current.interaction,
            routine: settle_routine_walk(current.interaction.routine, Date.now()),
          }
        : current.interaction,
    }));
  }, [
    animating,
    current_ground_y,
    effective_left,
    max_left,
    motion.mode,
    platforms,
    props.attention,
    rail_width,
    raw_left,
    start_motion,
    valid_ranges,
  ]);

  // 等横轨量完再补算离屏节拍；前台缩放和平台变化只校正站位，点星庆祝态由补算函数自身保持不推进。
  const rail_ready = animating && rail_width > 0;
  useLayoutEffect(() => {
    if (!rail_ready) return;
    const rail = live_position_ref.current;
    if (rail.mode !== "grounded") return;
    const snapshot = read_session_snapshot();
    const next = catch_up_mascot_routine(snapshot, Date.now(), rail, show_star);
    // 只在补算改变位置时重置锚点，保留前台第一步的跨阶判断。
    if (next.x_ratio !== snapshot.x_ratio) grounded_anchor_ref.current = null;
    update_mascot_session_runtime(() => next);
  }, [rail_ready, show_star]);

  // 下一次瞬时表情或工作气泡到期时刻，供停表期精准唤醒。
  const next_expiry = [
    interaction.dizzy_until,
    interaction.pout_until,
    interaction.happy_until,
    interaction.error_until,
    interaction.work_speech_until,
  ]
    .filter((until) => until > now)
    .reduce((min, until) => Math.min(min, until), Number.POSITIVE_INFINITY);

  // 隐藏页面或启用减动效时停表。待机和工作共用动作节拍，只有工作时安排工作气泡。
  useEffect(() => {
    if (!animating) return;
    let last_tick_at = Date.now();
    const timer = window.setInterval(() => {
      const tick_now = Date.now();
      const dt_ms = Math.max(0, tick_now - last_tick_at);
      last_tick_at = tick_now;

      update_mascot_session_runtime((snapshot) => {
        const current = snapshot.interaction;
        const active_mode = motion_mode_ref.current;
        const current_pose = resolve_mascot_pose(activity, current, tick_now, {
          dragging: active_mode === "dragging" || active_mode === "flying",
          show_star,
        });

        const { routine, action, x_ratio } = step_mascot_routine({
          pose: current_pose,
          grounded: active_mode === "grounded",
          routine: current.routine,
          action: current.action,
          x_ratio: snapshot.x_ratio,
          max_left,
          valid_ranges: live_position_ref.current.valid_ranges,
          dt_ms,
          now: tick_now,
        });
        const { work_speech_at, work_speech_until, trigger_kind } = step_work_speech({
          pose: current_pose,
          batch_running,
          work_speech_at: current.work_speech_at,
          work_speech_until: current.work_speech_until,
          blocked: snapshot.active_tip !== null,
          now: tick_now,
        });
        return {
          ...snapshot,
          tick: snapshot.tick + 1,
          now: tick_now,
          last_stepped_at: tick_now,
          x_ratio,
          interaction: {
            ...current,
            routine,
            action,
            work_speech_at,
            work_speech_until,
            speech: trigger_kind ? pick_session_speech(trigger_kind) : current.speech,
          },
        };
      });
    }, tick_interval);
    return () => window.clearInterval(timer);
  }, [animating, activity, tick_interval, batch_running, max_left, show_star]);

  // 减动效或页面隐藏停表期间，仍按临时期限精准唤醒一次以同步退出姿态与气泡。
  useEffect(() => {
    if (animating || !props.active || !Number.isFinite(next_expiry)) return;
    const timer = window.setTimeout(
      () =>
        update_mascot_session_runtime((current) => ({
          ...current,
          tick: current.tick + 1,
          now: Date.now(),
        })),
      Math.max(0, next_expiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [animating, props.active, next_expiry]);

  // 每次像素帧、主题或 DPR 变化时重绘 28×28 像素画布。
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
    draw_lingua_mascot(ctx, resolve_mascot_layers(frame), theme);
  }, [frame, theme, dpr]);

  /** 触发一次原地摸头/连戳反馈。 */
  function commit_poke(): void {
    const current_now = Date.now();
    const reaction = commit_session_poke(current_now);
    const speech = pick_session_speech(reaction.kind);
    update_mascot_session_runtime((current) => ({
      ...current,
      tick: current.tick + 1,
      now: current_now,
      interaction: {
        ...current.interaction,
        celebration: null,
        last_active_at: current_now,
        routine: null,
        speech,
        ...(reaction.kind === "pout"
          ? { happy_until: 0, pout_until: current_now + MASCOT_TIMING.POUT_DURATION_MS }
          : { happy_until: current_now + MASCOT_TIMING.HAPPY_DURATION_MS }),
      },
    }));
    apply_motion(GROUNDED_STATE);
  }

  /** 指针按下时锁定当前屏幕起点与活动盒边界；半空接住（含跳台阶途中）直接无缝接管拖拽态。 */
  function handle_pointer_down(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    cancel_flight();
    const bounds = measure_flight_bounds(rail_ref.current, rail_width);
    // 飞行或跳跃中途抓起时沿用当前屏幕位置，避免指针按下瞬间跳回落地前停靠位。
    const start_left = Math.max(0, Math.min(bounds.max_left, effective_left));
    const start_offset_y = effective_offset_y;
    const start_ground_y = resolve_ground_y(start_left, platforms_ref.current);
    const caught_in_air = start_offset_y < start_ground_y - MASCOT_PHYSICS.FLOOR_TOLERANCE_PX;
    const sample_t = performance.now();
    drag_ref.current = {
      pointer_id: event.pointerId,
      start_client_x: event.clientX,
      start_client_y: event.clientY,
      start_left,
      start_offset_y,
      bounds,
      moved: caught_in_air,
      last_left: start_left,
      samples: [{ x: start_left, y: start_offset_y, t: sample_t }],
    };
    if (caught_in_air) {
      apply_motion({
        mode: "dragging",
        left: Math.round(start_left),
        offset_y: Math.round(start_offset_y),
        tilt_deg: 0,
      });
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  /** 指针移动超过阈值后进入悬空拖拽态，同步更新位置、倾角与近期速度轨迹。 */
  function handle_pointer_move(event: ReactPointerEvent<HTMLDivElement>): void {
    const session = drag_ref.current;
    if (session === null || session.pointer_id !== event.pointerId) return;
    const delta_x = event.clientX - session.start_client_x;
    const delta_y = event.clientY - session.start_client_y;
    if (!session.moved && Math.hypot(delta_x, delta_y) > MASCOT_TIMING.DRAG_THRESHOLD_PX) {
      session.moved = true;
      const drag_now = Date.now();
      update_mascot_session_runtime((current) => ({
        ...current,
        now: drag_now,
        interaction: {
          ...current.interaction,
          last_active_at: drag_now,
          routine: null,
        },
      }));
    }
    if (!session.moved) return;
    const pos = resolve_drag_position(session, event.clientX, event.clientY, platforms_ref.current);
    const step_dx = pos.left - session.last_left;
    session.last_left = pos.left;
    // 采样记录钳制后的真实桌宠坐标，避免贴面按压回弹或抵墙时蓄出虚假初速度。
    session.samples = record_velocity_sample(session.samples, {
      x: pos.left,
      y: pos.offset_y,
      t: performance.now(),
    });
    apply_motion({
      mode: "dragging",
      left: Math.round(pos.left),
      offset_y: Math.round(pos.offset_y),
      tilt_deg: clamp_mascot_tilt(-step_dx * MASCOT_PHYSICS.DRAG_TILT_FACTOR),
    });
  }

  /** 指针抬起时区分单点摸头、静态平放与带惯性抛掷飞行。 */
  function handle_pointer_up(event: ReactPointerEvent<HTMLDivElement>): void {
    const session = drag_ref.current;
    if (session === null || session.pointer_id !== event.pointerId) return;
    drag_ref.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!session.moved) {
      commit_poke();
      return;
    }

    const current_platforms = platforms_ref.current;
    const pos = resolve_drag_position(session, event.clientX, event.clientY, current_platforms);
    if (reduced_motion) {
      // 减动效模式跳过飞行动画，按合法落位相对正下方支撑面的自由落体等效冲击 √(2gh) 直接结算。
      const settled = resolve_settled_left(pos.left, session.bounds.max_left, current_platforms);
      const drop_height = Math.max(0, resolve_ground_y(settled, current_platforms) - pos.offset_y);
      const drop_impact = Math.sqrt(2 * MASCOT_PHYSICS.GRAVITY_PX_S2 * drop_height);
      commit_landing(settled, session.bounds.max_left, {
        impact: resolve_landing_impact(drop_impact, false),
      });
      return;
    }

    const velocity = estimate_throw_velocity(session.samples, performance.now());
    const flight = create_mascot_flight(
      pos.left,
      pos.offset_y,
      velocity,
      session.bounds,
      current_platforms,
    );
    if (flight === null) {
      const settled = resolve_settled_left(pos.left, session.bounds.max_left, current_platforms);
      commit_landing(settled, session.bounds.max_left, { impact: "soft" });
      return;
    }
    start_motion(flight, session.bounds, { mode: "flying" });
  }

  /** 指针取消或捕获丢失时安全恢复落地态，同时刷新活跃时钟避免退出庆祝瞬间入睡。 */
  function handle_pointer_cancel(): void {
    if (drag_ref.current === null) return;
    drag_ref.current = null;
    cancel_flight();
    const now = Date.now();
    update_mascot_session_runtime((current) => ({
      ...current,
      tick: current.tick + 1,
      now,
      interaction: { ...current.interaction, celebration: null, last_active_at: now },
    }));
    apply_motion(GROUNDED_STATE);
  }

  const mascot_style: CSSProperties = {
    left: `${effective_left}px`,
    transform:
      effective_offset_y !== 0 || motion.tilt_deg !== 0
        ? `translate3d(0, ${effective_offset_y}px, 0) rotate(${motion.tilt_deg}deg)`
        : undefined,
  };

  const bubble_side = resolve_bubble_side(effective_left, max_left);
  // 坐姿只下移画面与气泡。点击区域、拖拽起点和物理落点仍以平台为准。
  const seat_offset = stance.kind === "sit" ? SEAT_OFFSET_PX : 0;
  const bubble_anchor_style = {
    "--mascot-anchor-x": `${effective_left + MASCOT_CANVAS_CSS_SIZE / 2}px`,
    "--mascot-anchor-y": `${Math.max(0, -effective_offset_y) - seat_offset}px`,
  } as CSSProperties;

  return (
    <>
      <div ref={rail_ref} className="agent-mascot-rail">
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
                onClick={() => set_star_dialog_round_id(props.exported_round_id)}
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
                onPointerEnter={() => set_hovered_tip_id(bubble.tip.id)}
                onPointerLeave={() => set_hovered_tip_id(null)}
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
          data-dragging={motion.mode === "dragging" || undefined}
          data-pose={pose}
          data-stance={stance.kind}
          data-action={frame.action}
          style={mascot_style}
          aria-hidden="true"
          onPointerDown={handle_pointer_down}
          onPointerMove={handle_pointer_move}
          onPointerUp={handle_pointer_up}
          onPointerCancel={handle_pointer_cancel}
          onLostPointerCapture={handle_pointer_cancel}
        >
          <canvas
            ref={canvas_ref}
            className="agent-mascot__canvas"
            style={{ translate: seat_offset ? `0 ${seat_offset}px` : undefined }}
          />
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
          onClose={() => set_star_dialog_round_id(null)}
        />
      ) : null}
    </>
  );
}
