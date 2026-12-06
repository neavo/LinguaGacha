/** 灵瓜娘桌宠节拍、超时与交互阈值常量。 */
export const MASCOT_TIMING = Object.freeze({
  TICK_MS: 100, // 活跃态 10fps 像素节拍
  SLEEP_TICK_MS: 400, // 趴睡态降频节拍，减少后台重绘
  IDLE_ROUTINE_START_MS: 10_000, // 空闲后进入轻日常循环的起点
  IDLE_ROUTINE_CYCLE_MS: 14_000, // 每轮轻日常总周期
  IDLE_ROUTINE_WARMUP_MS: 2_500, // 每轮轻日常前段停留待机时长
  IDLE_ROUTINE_ACTIVE_MS: 4_500, // 每轮轻日常动作持续时长
  IDLE_TO_YAWN_MS: 35_000, // 空闲触发睡前伸懒腰阈值
  IDLE_TO_SLEEP_MS: 45_000, // 空闲进入趴睡阈值
  HAPPY_DURATION_MS: 3_000, // 单点摸头开心持续时长
  POUT_DURATION_MS: 3_000, // 连戳触发傲娇炸毛持续时长
  DIZZY_DURATION_MS: 3_000, // 高空坠落眩晕持续时长
  ERROR_DURATION_MS: 3_000, // 出错瞬时委屈持续时长
  LAND_BOUNCE_MS: 240, // 落地压扁回弹时长
  DRAG_THRESHOLD_PX: 4, // 区分点击摸头与拖拽拎起的位移阈值
  POKE_COMBO_WINDOW_MS: 3_000, // 连续摸头计入连击的时间窗
  POKE_COMBO_POUT_COUNT: 3, // 连击达到此次数后触发傲娇炸毛
  DIZZY_LIFT_THRESHOLD_PX: 200, // 触发高空眩晕的最小拎起高度
  STROLL_MAX_OFFSET_PX: 48, // 小碎步往返最大横向位移
  DEFAULT_X_RATIO: 0.04, // 默认停靠左侧安全比例
  BLINK_PERIOD_TICKS: 36, // 确定性眨眼周期（tick）
  BLINK_DURATION_TICKS: 2, // 单次闭眼持续（tick）
  FALL_MIN_LIFT_PX: 2, // 低于此高度视为原地松手，不播放下落
  FALL_MIN_MS: 110, // 自由落体最短时长
  FALL_MAX_MS: 420, // 自由落体最长时长
});

/** 全部 13 种离散姿态（按 resolve_mascot_pose 优先级从高到低排列）。 */
export const ALL_MASCOT_POSES = Object.freeze([
  "dragging",
  "dizzy",
  "pout",
  "happy",
  "attention",
  "batch_working",
  "working",
  "error",
  "sleep",
  "yawn",
  "sit",
  "stroll",
  "idle",
] as const);

export type MascotPose = (typeof ALL_MASCOT_POSES)[number];

/** 来自 Agent 与批量任务运行态的外部输入信号。 */
export type MascotSignals = Readonly<{
  agent_running: boolean;
  batch_running: boolean;
  attention: boolean;
  has_error: boolean;
}>;

/** 桌宠局部交互时间窗与持久状态。 */
export type MascotInteraction = Readonly<{
  dragging: boolean;
  celebrating: boolean; // 任务或导出成功后的持久开心态
  happy_until: number;
  pout_until: number;
  dizzy_until: number;
  error_until: number;
  land_until: number;
  last_active_at: number;
}>;

/** 传入像素绘制层的单帧快照。 */
export type MascotFrame = Readonly<{
  pose: MascotPose;
  tick: number;
  blink: boolean;
  bouncing: boolean;
}>;

/** 单次摸头连击结算结果。 */
export type PokeReaction = Readonly<{
  kind: "happy" | "pout";
  count: number;
  at: number;
}>;

type IdleRoutineWindow = Readonly<{
  kind: "sit" | "stroll";
  cycle_index: number;
  progress: number;
}>;

/** 计算当前空闲时长所处的轻日常动作窗口，不在动作窗口内返回 null。 */
function resolve_idle_routine_window(idle_ms: number): IdleRoutineWindow | null {
  if (idle_ms < MASCOT_TIMING.IDLE_ROUTINE_START_MS) return null;
  const elapsed = idle_ms - MASCOT_TIMING.IDLE_ROUTINE_START_MS;
  const cycle_index = Math.floor(elapsed / MASCOT_TIMING.IDLE_ROUTINE_CYCLE_MS);
  const offset_in_cycle = elapsed % MASCOT_TIMING.IDLE_ROUTINE_CYCLE_MS;
  // 每轮前段先停留常规待机，再进入轻日常动作，避免刚空闲就频繁切换。
  const active_elapsed = offset_in_cycle - MASCOT_TIMING.IDLE_ROUTINE_WARMUP_MS;
  if (active_elapsed < 0 || active_elapsed >= MASCOT_TIMING.IDLE_ROUTINE_ACTIVE_MS) return null;
  return {
    kind: cycle_index % 2 === 0 ? "sit" : "stroll",
    cycle_index,
    progress: active_elapsed / MASCOT_TIMING.IDLE_ROUTINE_ACTIVE_MS,
  };
}

/** 按固定优先级将运行态与局部交互映射为单一离散姿态。 */
export function resolve_mascot_pose(
  signals: MascotSignals,
  interaction: MascotInteraction,
  now: number,
): MascotPose {
  if (interaction.dragging) return "dragging";
  if (now < interaction.dizzy_until) return "dizzy";
  if (now < interaction.pout_until) return "pout";
  if (now < interaction.happy_until) return "happy";
  if (signals.attention) return "attention";
  if (signals.batch_running) return "batch_working";
  if (signals.agent_running) return "working";
  if (signals.has_error || now < interaction.error_until) return "error";
  // 任务或导出成功后的喜悦一直保留到下一次状态切换或交互。
  if (interaction.celebrating) return "happy";

  const idle_ms = Math.max(0, now - interaction.last_active_at);
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_SLEEP_MS) return "sleep";
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_YAWN_MS) return "yawn";
  return resolve_idle_routine_window(idle_ms)?.kind ?? "idle";
}

/** 打盹态降频以减少后台重绘，其余活跃态保持 10fps 像素节拍。 */
export function resolve_tick_interval(pose: MascotPose): number {
  return pose === "sleep" ? MASCOT_TIMING.SLEEP_TICK_MS : MASCOT_TIMING.TICK_MS;
}

/** 使用确定性周期控制眨眼，避免随机状态难以预测和复现。 */
export function is_blinking_tick(tick: number): boolean {
  const step = Math.abs(Math.trunc(tick)) % MASCOT_TIMING.BLINK_PERIOD_TICKS;
  return step >= MASCOT_TIMING.BLINK_PERIOD_TICKS - MASCOT_TIMING.BLINK_DURATION_TICKS;
}

/** 短时间内连续摸头累计至阈值后触发傲娇炸毛并清零连击，单点零延迟触发开心。 */
export function resolve_poke_reaction(
  prev_count: number,
  prev_at: number,
  now: number,
): PokeReaction {
  const within_window = prev_count > 0 && now - prev_at <= MASCOT_TIMING.POKE_COMBO_WINDOW_MS;
  const next_count = within_window ? prev_count + 1 : 1;
  if (next_count >= MASCOT_TIMING.POKE_COMBO_POUT_COUNT) {
    return { kind: "pout", count: 0, at: now };
  }
  return { kind: "happy", count: next_count, at: now };
}

/** 在小碎步散步窗口内输出确定性往返横移偏移，走出一段再平滑走回基准位。 */
export function resolve_stroll_offset_px(idle_ms: number): number {
  const window = resolve_idle_routine_window(idle_ms);
  if (window === null || window.kind !== "stroll") return 0;
  // 半周期正弦往返：从 0 平滑走到峰值再回到 0，避免切回待机时位置突跳。
  const wave = Math.sin(window.progress * Math.PI);
  const direction = Math.floor(window.cycle_index / 2) % 2 === 0 ? 1 : -1;
  return Math.round(direction * wave * MASCOT_TIMING.STROLL_MAX_OFFSET_PX);
}

/** 将横轨归一化比例钳制到 [0, 1] 合法区间。 */
export function clamp_x_ratio(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 解析本机存储的停靠比例，缺失或非法值回退至默认左侧安全位。 */
export function parse_x_ratio(raw: string | null): number {
  if (raw === null || raw.trim() === "") return MASCOT_TIMING.DEFAULT_X_RATIO;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clamp_x_ratio(parsed) : MASCOT_TIMING.DEFAULT_X_RATIO;
}

/** 按松手时的拎起高度估算自由落体时长，低抬短促、高抬有轻快坠落感。 */
export function resolve_fall_duration_ms(lift_px: number): number {
  if (lift_px <= MASCOT_TIMING.FALL_MIN_LIFT_PX) return 0;
  const raw = Math.round(Math.sqrt(lift_px) * 24);
  return Math.max(MASCOT_TIMING.FALL_MIN_MS, Math.min(MASCOT_TIMING.FALL_MAX_MS, raw));
}
