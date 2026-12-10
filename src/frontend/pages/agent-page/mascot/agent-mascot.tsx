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
  clamp_mascot_tilt,
  create_mascot_flight,
  create_mascot_hop,
  estimate_throw_velocity,
  MASCOT_PHYSICS,
  record_velocity_sample,
  resolve_ground_y,
  resolve_landing_impact,
  step_mascot_flight,
  type MascotFlightBounds,
  type MascotFlightState,
  type MascotLandingImpact,
  type MascotPlatform,
  type PointerVelocitySample,
} from "./lingua-mascot-physics";
import {
  claim_session_mascot_tip,
  clamp_x_ratio,
  is_blinking_tick,
  MASCOT_TIMING,
  parse_x_ratio,
  pick_mascot_speech_key,
  resolve_bubble_side,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_mascot_stance,
  resolve_poke_reaction,
  resolve_routine_mode,
  resolve_tick_interval,
  step_mascot_routine,
  step_work_speech,
  type MascotInteraction,
  type MascotPose,
  type MascotSignals,
  type MascotSpeech,
  type MascotSpeechKind,
  type MascotStance,
  type MascotTip,
  type MascotTipContext,
} from "./lingua-mascot-state";
import "./agent-mascot.css";

const X_RATIO_STORAGE_KEY = "lg-agent-mascot-x-ratio"; // 本机停靠横向比例存储键
const STAR_PROMPT_DISMISSED_STORAGE_KEY = "lg-github-star-prompt-dismissed"; // 点星不再提醒本机存储键
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"; // 系统减动效媒体查询
const LIFT_TOP_MARGIN_PX = 8; // 拎起与跳跃时距离对话页容器顶边的安全留白
// 仅观测对话页私有的状态卡片与输入队列，不耦合通用 features 组件。
const MASCOT_PLATFORM_SELECTOR = ".agent-doing, .agent-translation-status, .agent-input-queue";
const EMPTY_PLATFORMS: readonly MascotPlatform[] = Object.freeze([]); // 无平台时复用稳定引用，避免无效重渲染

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

/** 拖拽、抛掷飞行与自主跨阶期间的瞬时运动渲染态。 */
type MotionState = Readonly<{
  mode: "grounded" | "hopping" | "dragging" | "flying";
  left: number | null; // 运动接管期的横轨像素位，落地后为 null
  offset_y: number; // 运动接管期相对操作区顶边的竖直偏移（≤ 0）
  tilt_deg: number; // 当前惯性倾角（deg）
}>;

/** 将连续飞行或自主跳跃态投影为组件渲染快照（自主跳台阶不歪斜机身）。 */
function to_motion_snapshot(flight: MascotFlightState, mode: "flying" | "hopping"): MotionState {
  return {
    mode,
    left: Math.round(flight.left),
    offset_y: Math.round(flight.offset_y),
    tilt_deg:
      mode === "flying" ? clamp_mascot_tilt(-flight.vx * MASCOT_PHYSICS.FLIGHT_TILT_FACTOR) : 0,
  };
}

/** 上一次平稳站立时的横轨位置、高度与横轨宽度快照，用于区分走动跨阶与原地地形突变。 */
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

/** 仅由运行时状态机持有的交互时间窗与伴随台词（dragging 由 MotionState 单源维护）。 */
type TimedInteraction = Omit<MascotInteraction, "dragging"> & {
  speech: MascotSpeech | null;
};

/** 桌宠时钟、位置、瞬时交互与小 Tip 的不可变快照，供渲染纯函数消费。 */
type MascotRuntimeSnapshot = Readonly<{
  tick: number;
  now: number;
  x_ratio: number;
  interaction: TimedInteraction;
  active_tip: MascotTip | null;
  tip_hovered: boolean;
}>;

/** 创建每个挂载实例独占的初始时钟与交互状态快照。 */
function create_initial_mascot_runtime(): MascotRuntimeSnapshot {
  const initial_now = Date.now();
  return {
    tick: 0,
    now: initial_now,
    x_ratio: parse_x_ratio(window.localStorage.getItem(X_RATIO_STORAGE_KEY)),
    interaction: {
      celebrating: false,
      happy_until: 0,
      pout_until: 0,
      dizzy_until: 0,
      error_until: 0,
      land_until: 0,
      last_active_at: initial_now,
      routine: null,
      work_speech_at: 0,
      work_speech_until: 0,
      speech: null,
    },
    active_tip: null,
    tip_hovered: false,
  };
}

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

/** 计算指针当前坐标对应的合法横轨位置与贴面竖直偏移（不穿入状态卡片内部）。 */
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
  const ground_y = resolve_ground_y(left, platforms);
  const offset_y = Math.max(
    -session.bounds.max_lift_px,
    Math.min(ground_y, session.start_offset_y + (client_y - session.start_client_y)),
  );
  return { left, offset_y };
}

/**
 * 挂在 Agent 操作区顶边的像素灵瓜娘桌宠。
 * 将状态区卡片投影为同一 2D 平面的单向台阶，独立订阅批量任务与主题，避免引发整页重渲染。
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
  const [platforms, set_platforms] = useState<readonly MascotPlatform[]>(EMPTY_PLATFORMS); // 状态区投影出的当前平台列表
  const [motion, set_motion] = useState<MotionState>(GROUNDED_STATE); // 拖拽、抛掷与自主跨阶期间的瞬时运动态
  const [page_visible, set_page_visible] = useState<boolean>(() => !document.hidden); // 仅隐藏页停表，窗口失焦但可见时正常动画
  const [runtime, set_runtime] = useState<MascotRuntimeSnapshot>(create_initial_mascot_runtime); // 节拍、横向比例、交互时间窗与小 Tip 运行态
  const [star_dismissed, set_star_dismissed] = useState<boolean>(
    () => window.localStorage.getItem(STAR_PROMPT_DISMISSED_STORAGE_KEY) === "1",
  ); // 点星提示本机永久关闭偏好
  const [star_dialog_open, set_star_dialog_open] = useState(false); // 点星确认弹窗显隐
  const [prev_exported_round_id, set_prev_exported_round_id] = useState<string | null>(
    props.exported_round_id,
  ); // 追踪导出轮次切换，换轮时收起旧点星弹窗
  if (prev_exported_round_id !== props.exported_round_id) {
    set_prev_exported_round_id(props.exported_round_id);
    // 换到新导出轮次时关闭上一轮可能仍打开的点星弹窗。
    if (star_dialog_open) set_star_dialog_open(false);
  }

  const drag_ref = useRef<DragSession | null>(null); // 当前进行中的拖拽会话
  const flight_raf_ref = useRef<number | null>(null); // 进行中的抛物线/自主跳跃动画帧句柄
  const platforms_ref = useRef<readonly MascotPlatform[]>(EMPTY_PLATFORMS); // 供物理帧与事件回调读取最新平台轮廓
  const motion_mode_ref = useRef<MotionState["mode"]>("grounded"); // 同步镜像，避免定时器与动画帧竞态
  const grounded_anchor_ref = useRef<GroundedAnchor | null>(null); // 上次平稳站立锚点，用于检测走动跨阶与地形突变
  const last_speech_key_ref = useRef<Partial<Record<MascotSpeechKind, LocaleKey>>>({}); // 各姿态最近台词键，避免连续复读
  const poke_combo_ref = useRef<{ count: number; at: number }>({ count: 0, at: 0 }); // 摸头连击计数与最近时刻
  const was_agent_running_ref = useRef(props.agent_running); // 记录本轮是否真实运行过，避免历史恢复误触庆祝
  const prev_chat_running_ref = useRef(props.chat_running); // 捕获发消息进入对话运行的上升沿
  const prev_error_ref = useRef(props.has_error); // 捕获出错信号的上升沿
  const prev_completed_round_ref = useRef<string | null>(props.completed_round_id); // 避免同一轮次重复触发庆祝
  const prev_exported_round_ref = useRef<string | null>(props.exported_round_id); // 捕获导出完成的轮次变化
  const tip_remaining_ms_ref = useRef<number>(MASCOT_TIMING.TIP_DURATION_MS); // 小 Tip 剩余停留毫秒数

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

  /** 收起当前小 Tip 并同步复位悬停状态。 */
  const clear_tip = useCallback((): void => {
    set_runtime((current) =>
      current.active_tip === null && !current.tip_hovered
        ? current
        : { ...current, active_tip: null, tip_hovered: false },
    );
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

  /** 用户拖拽/抛掷触地瞬间保存停靠比例并按冲击档位结算回弹、轻撞「哎呀」或眩晕。 */
  const commit_landing = useCallback(
    (final_left: number, max_left: number, impact: MascotLandingImpact): void => {
      const next_x_ratio = max_left > 0 ? clamp_x_ratio(final_left / max_left) : null;
      if (next_x_ratio !== null) {
        window.localStorage.setItem(X_RATIO_STORAGE_KEY, String(next_x_ratio));
      }
      const land_now = Date.now();
      const reaction =
        impact === "dizzy"
          ? {
              dizzy_until: land_now + MASCOT_TIMING.DIZZY_DURATION_MS,
              speech: pick_speech("dizzy"),
            }
          : impact === "bump"
            ? {
                pout_until: land_now + MASCOT_TIMING.POUT_DURATION_MS,
                speech: pick_speech("bump"),
              }
            : {};
      const settled_left = next_x_ratio !== null ? Math.round(next_x_ratio * max_left) : 0;
      grounded_anchor_ref.current = {
        left: settled_left,
        y: resolve_ground_y(settled_left, platforms_ref.current),
        rail_width: -1, // 落地首帧只对齐高度，不误判为自主走动跨阶
      };
      set_runtime((current) => ({
        ...current,
        tick: current.tick + 1,
        now: land_now,
        x_ratio: next_x_ratio ?? current.x_ratio,
        interaction: {
          ...current.interaction,
          celebrating: false,
          land_until: land_now + MASCOT_TIMING.LAND_BOUNCE_MS,
          last_active_at: land_now,
          routine: null,
          ...reaction,
        },
      }));
      apply_motion(GROUNDED_STATE);
    },
    [apply_motion, pick_speech],
  );

  /** 自主跳上/跳下台阶落地：仅轻盈压扁回弹，不改本机偏好，越过漫步目标时自然收尾避免折返。 */
  const commit_hop_landing = useCallback(
    (final_left: number, max_left: number, hop_dir: number): void => {
      const next_x_ratio = max_left > 0 ? clamp_x_ratio(final_left / max_left) : null;
      const land_now = Date.now();
      const settled_left = next_x_ratio !== null ? Math.round(next_x_ratio * max_left) : 0;
      grounded_anchor_ref.current = {
        left: settled_left,
        y: resolve_ground_y(settled_left, platforms_ref.current),
        rail_width: -1, // 落地首帧只对齐高度，不误判为自主走动跨阶
      };
      set_runtime((current) => {
        const routine = current.interaction.routine;
        const resolved_ratio = next_x_ratio ?? current.x_ratio;
        const reached_stroll_target =
          routine?.kind === "stroll" &&
          hop_dir !== 0 &&
          ((hop_dir > 0 && resolved_ratio >= routine.target_x_ratio) ||
            (hop_dir < 0 && resolved_ratio <= routine.target_x_ratio));
        return {
          ...current,
          tick: current.tick + 1,
          now: land_now,
          x_ratio: resolved_ratio,
          interaction: {
            ...current.interaction,
            land_until: land_now + MASCOT_TIMING.LAND_BOUNCE_MS,
            routine: reached_stroll_target ? null : routine,
          },
        };
      });
      apply_motion(GROUNDED_STATE);
    },
    [apply_motion],
  );

  /** 启动短时 2D 抛物线与贴面滑行循环，供玩家抛掷与自主跨台阶共用，停稳后立即回到 0 CPU。 */
  const start_motion = useCallback(
    (
      initial: MascotFlightState,
      bounds: MascotFlightBounds,
      mode: "flying" | "hopping",
      hop_dir = 0,
    ): void => {
      cancel_flight();
      let flight = initial;
      let last_frame_at = performance.now();
      apply_motion(to_motion_snapshot(flight, mode));

      const step = (frame_now: number): void => {
        const dt_ms = Math.max(0, frame_now - last_frame_at);
        last_frame_at = frame_now;
        const result = step_mascot_flight(flight, dt_ms, bounds, platforms_ref.current);
        if (result.landed) {
          flight_raf_ref.current = null;
          if (mode === "hopping") {
            commit_hop_landing(result.state.left, bounds.max_left, hop_dir);
          } else {
            commit_landing(
              result.state.left,
              bounds.max_left,
              resolve_landing_impact(result.state.max_impact, result.state.hit_wall),
            );
          }
          return;
        }
        flight = result.state;
        apply_motion(to_motion_snapshot(flight, mode));
        flight_raf_ref.current = window.requestAnimationFrame(step);
      };

      flight_raf_ref.current = window.requestAnimationFrame(step);
    },
    [apply_motion, cancel_flight, commit_hop_landing, commit_landing],
  );

  // 卸载时回收可能尚未结束的飞行或跳跃动画帧。
  useEffect(() => () => cancel_flight(), [cancel_flight]);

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

  // 页面隐藏时停表并安全收尾（后台 0 CPU）；窗口可见但失焦时正常继续动画，仅收尾进行中的指针拖拽/飞行。
  useEffect(() => {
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
    const on_visibility_change = (): void => {
      const visible = !document.hidden;
      set_page_visible(visible);
      if (visible) return;
      cancel_flight();
      drag_ref.current = null;
      if (motion_mode_ref.current !== "grounded") {
        apply_motion(GROUNDED_STATE);
      }
      set_runtime((current) =>
        current.interaction.routine === null
          ? current
          : {
              ...current,
              interaction: { ...current.interaction, routine: null },
            },
      );
    };
    window.addEventListener("blur", abort_user_motion);
    document.addEventListener("visibilitychange", on_visibility_change);
    return () => {
      window.removeEventListener("blur", abort_user_motion);
      document.removeEventListener("visibilitychange", on_visibility_change);
    };
  }, [apply_motion, cancel_flight]);

  // 将轮次成功、导出完成、出错、活跃信号与对话小 Tip 投影到桌宠运行时快照。
  useEffect(() => {
    const now = Date.now();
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
    const export_completed = export_changed && props.exported_round_id !== null && !props.restoring;
    const error_entered = !prev_error_ref.current && props.has_error;
    const chat_started =
      !props.restoring &&
      props.active &&
      props.chat_running &&
      !prev_chat_running_ref.current &&
      !props.attention &&
      !props.has_error;

    prev_error_ref.current = props.has_error;
    prev_completed_round_ref.current = props.completed_round_id;
    prev_exported_round_ref.current = props.exported_round_id;
    prev_chat_running_ref.current = props.chat_running;

    const claimed_tip = chat_started ? claim_session_mascot_tip(props.tip_context) : null;
    if (claimed_tip !== null) {
      tip_remaining_ms_ref.current = MASCOT_TIMING.TIP_DURATION_MS;
    }

    set_runtime((snapshot) => {
      const current = snapshot.interaction;
      let next = current;
      const in_working = any_running && !props.attention && !props.has_error;

      if (any_running || props.attention || props.has_error) {
        next = {
          ...next,
          celebrating: false,
          last_active_at: now,
          routine: in_working && next.routine?.mode === "working" ? next.routine : null,
        };
      }
      if (!in_working && (next.work_speech_at !== 0 || next.work_speech_until !== 0)) {
        next = { ...next, work_speech_at: 0, work_speech_until: 0 };
      }
      if (error_entered) {
        next = {
          ...next,
          celebrating: false,
          error_until: Math.max(next.error_until, now + MASCOT_TIMING.ERROR_DURATION_MS),
          last_active_at: now,
          routine: null,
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
          routine: null,
        };
      }

      const tip_invalid =
        snapshot.active_tip !== null &&
        (props.attention || props.has_error || !props.tip_context[snapshot.active_tip.id]);
      const next_tip = claimed_tip ?? (tip_invalid ? null : snapshot.active_tip);
      const next_hovered = claimed_tip !== null || next_tip === null ? false : snapshot.tip_hovered;

      if (
        next === current &&
        next_tip === snapshot.active_tip &&
        next_hovered === snapshot.tip_hovered
      ) {
        return snapshot;
      }
      return {
        ...snapshot,
        tick: next === current ? snapshot.tick : snapshot.tick + 1,
        now: next === current ? snapshot.now : now,
        interaction: next,
        active_tip: next_tip,
        tip_hovered: next_hovered,
      };
    });
  }, [
    any_running,
    props.active,
    props.agent_running,
    props.chat_running,
    props.attention,
    props.has_error,
    props.restoring,
    props.completed_round_id,
    props.exported_round_id,
    props.tip_context,
    pick_speech,
  ]);

  const { tick, now, x_ratio, interaction, active_tip, tip_hovered } = runtime;
  const signals: MascotSignals = {
    agent_running: props.agent_running,
    batch_running,
    attention: props.attention,
    has_error: props.has_error,
  };
  const user_airborne = motion.mode === "dragging" || motion.mode === "flying";
  const pose: MascotPose = resolve_mascot_pose(
    signals,
    { ...interaction, dragging: user_airborne },
    now,
  );
  // 自主跳上/跳下台阶时不切 dragging，保持上身姿态与气泡，仅切换下半身收脚层。
  const stance: MascotStance = resolve_mascot_stance(
    pose,
    interaction.routine,
    motion.mode === "hopping",
  );
  const show_star =
    props.exported_round_id !== null &&
    !star_dismissed &&
    !any_running &&
    !props.attention &&
    !props.has_error; // 仅在已导出且空闲无打扰时允许挂出点星气泡
  const bubble = resolve_mascot_bubble({
    pose,
    interaction,
    speech: interaction.speech,
    show_star,
    active_tip,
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

  const animating = props.active && page_visible && !reduced_motion;
  const tick_interval = resolve_tick_interval(pose);
  const max_left = Math.max(0, rail_width - MASCOT_CANVAS_CSS_SIZE); // 横轨可移动最大左偏移（px）
  const base_left = Math.round(x_ratio * max_left);
  const effective_left = motion.left !== null ? motion.left : base_left;
  const current_ground_y = resolve_ground_y(effective_left, platforms);
  const effective_offset_y = motion.mode === "grounded" ? current_ground_y : motion.offset_y;

  // 走动跨过台阶边缘或脚下台阶动态变化时，在绘制前无缝触发自主跨阶或原地起落（首次量测、减动效与决策切换静默对齐）。
  useLayoutEffect(() => {
    if (motion.mode !== "grounded" || rail_width <= 0) return;
    const prev = grounded_anchor_ref.current;
    grounded_anchor_ref.current = { left: base_left, y: current_ground_y, rail_width };
    if (prev === null || prev.y === current_ground_y) return;
    if (!animating || props.attention) return;

    const stepped = prev.rail_width === rail_width && prev.left !== base_left;
    const bounds = measure_flight_bounds(rail_ref.current, rail_width);
    const hop = create_mascot_hop({
      from_left: stepped ? prev.left : base_left,
      from_y: prev.y,
      target_y: current_ground_y,
      bounds,
      ...(stepped ? { step_left: base_left, platforms } : {}),
    });
    start_motion(hop, bounds, "hopping", stepped ? Math.sign(base_left - prev.left) : 0);
  }, [
    animating,
    base_left,
    current_ground_y,
    motion.mode,
    platforms,
    props.attention,
    rail_width,
    start_motion,
  ]);

  const next_expiry = [
    interaction.dizzy_until,
    interaction.pout_until,
    interaction.happy_until,
    interaction.error_until,
    interaction.work_speech_until,
  ]
    .filter((until) => until > now)
    .reduce((min, until) => Math.min(min, until), Number.POSITIVE_INFINITY);

  // 按当前姿态节拍推进像素帧、统一自主节律与长任务偶尔反馈，隐藏页或减动效时停表。
  useEffect(() => {
    if (!animating) return;
    let last_tick_at = Date.now();
    const timer = window.setInterval(() => {
      const tick_now = Date.now();
      const dt_ms = Math.max(0, tick_now - last_tick_at);
      last_tick_at = tick_now;

      set_runtime((snapshot) => {
        const current = snapshot.interaction;
        let next_interaction = current;
        let next_x_ratio = snapshot.x_ratio;
        const active_mode = motion_mode_ref.current;
        const current_pose = resolve_mascot_pose(
          {
            agent_running: props.agent_running,
            batch_running,
            attention: props.attention,
            has_error: props.has_error,
          },
          { ...current, dragging: active_mode === "dragging" || active_mode === "flying" },
          tick_now,
        );

        // 自主跳跃期间暂停推进水平漫步，待落地后从落点继续走向原目标。
        if (active_mode === "grounded") {
          const routine_mode = resolve_routine_mode(current_pose, current.last_active_at, tick_now);
          if (routine_mode !== null) {
            const stepped = step_mascot_routine({
              mode: routine_mode,
              routine: current.routine,
              x_ratio: snapshot.x_ratio,
              max_left,
              dt_ms,
              now: tick_now,
            });
            next_interaction = { ...next_interaction, routine: stepped.routine };
            next_x_ratio = stepped.x_ratio;
          } else if (next_interaction.routine !== null) {
            next_interaction = { ...next_interaction, routine: null };
          }
        }

        const work_speech = step_work_speech({
          pose: current_pose,
          work_speech_at: next_interaction.work_speech_at,
          work_speech_until: next_interaction.work_speech_until,
          blocked: snapshot.active_tip !== null,
          now: tick_now,
        });
        if (
          work_speech.work_speech_at !== next_interaction.work_speech_at ||
          work_speech.work_speech_until !== next_interaction.work_speech_until ||
          work_speech.trigger_kind !== null
        ) {
          next_interaction = {
            ...next_interaction,
            work_speech_at: work_speech.work_speech_at,
            work_speech_until: work_speech.work_speech_until,
            speech:
              work_speech.trigger_kind !== null
                ? pick_speech(work_speech.trigger_kind)
                : next_interaction.speech,
          };
        }

        return {
          ...snapshot,
          tick: snapshot.tick + 1,
          now: tick_now,
          x_ratio: next_x_ratio,
          interaction: next_interaction,
        };
      });
    }, tick_interval);
    return () => window.clearInterval(timer);
  }, [
    animating,
    tick_interval,
    props.agent_running,
    batch_running,
    props.attention,
    props.has_error,
    max_left,
    pick_speech,
  ]);

  // 减动效或页面隐藏停表期间，仍按临时期限精准唤醒一次以同步退出姿态与气泡。
  useEffect(() => {
    if (animating || !props.active || !Number.isFinite(next_expiry)) return;
    const timer = window.setTimeout(
      () =>
        set_runtime((current) => ({
          ...current,
          tick: current.tick + 1,
          now: Date.now(),
        })),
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
        stance: reduced_motion ? "stand" : stance,
        tick: reduced_motion ? 0 : tick,
        blink: !reduced_motion && is_blinking_tick(tick),
        bouncing: !reduced_motion && Date.now() < interaction.land_until,
      },
      theme,
    );
  }, [pose, stance, tick, theme, dpr, reduced_motion, interaction.land_until]);

  /** 触发一次原地摸头/连戳反馈。 */
  function commit_poke(): void {
    const current_now = Date.now();
    const reaction = resolve_poke_reaction(
      poke_combo_ref.current.count,
      poke_combo_ref.current.at,
      current_now,
    );
    poke_combo_ref.current = { count: reaction.count, at: reaction.at };
    set_runtime((current) => ({
      ...current,
      tick: current.tick + 1,
      now: current_now,
      interaction: {
        ...current.interaction,
        celebrating: false,
        last_active_at: current_now,
        routine: null,
        speech: pick_speech(reaction.kind),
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
    const caught_in_air = start_offset_y < start_ground_y - 1;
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
      set_runtime((current) => ({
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
      // 减动效模式跳过飞行动画，按相对正下方支撑面的自由落体等效冲击 √(2gh) 直接结算。
      const drop_height = Math.max(0, resolve_ground_y(pos.left, current_platforms) - pos.offset_y);
      const drop_impact = Math.sqrt(2 * MASCOT_PHYSICS.GRAVITY_PX_S2 * drop_height);
      commit_landing(pos.left, session.bounds.max_left, resolve_landing_impact(drop_impact, false));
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
      commit_landing(pos.left, session.bounds.max_left, "soft");
      return;
    }
    start_motion(flight, session.bounds, "flying");
  }

  /** 指针取消或捕获丢失时安全恢复落地态。 */
  function handle_pointer_cancel(): void {
    if (drag_ref.current === null) return;
    drag_ref.current = null;
    cancel_flight();
    set_runtime((current) => ({
      ...current,
      tick: current.tick + 1,
      now: Date.now(),
      interaction: { ...current.interaction, celebrating: false },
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
  const bubble_anchor_style = {
    "--mascot-anchor-x": `${effective_left + MASCOT_CANVAS_CSS_SIZE / 2}px`,
    "--mascot-anchor-y": `${Math.max(0, -effective_offset_y)}px`,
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
                onPointerEnter={() =>
                  set_runtime((current) =>
                    current.tip_hovered ? current : { ...current, tip_hovered: true },
                  )
                }
                onPointerLeave={() =>
                  set_runtime((current) =>
                    !current.tip_hovered ? current : { ...current, tip_hovered: false },
                  )
                }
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
          data-stance={stance}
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
