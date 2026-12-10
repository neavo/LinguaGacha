import { MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-sprites";

/** 灵瓜娘抛掷、单向平台落脚、碰壁反弹、地面滑停与冲击分档物理常量。 */
export const MASCOT_PHYSICS = Object.freeze({
  GRAVITY_PX_S2: 3_000, // 竖直重力加速度（px/s²）
  AIR_DRAG_PER_S: 1.2, // 空中水平空气阻力系数，消除真空等速飘移感
  GROUND_LAND_VX_RETAIN: 0.72, // 空中触地瞬间保留的水平动量比例
  GROUND_FRICTION_PX_S2: 2_800, // 贴地滑行摩擦减速度（px/s²）
  GROUND_STOP_VX_PX_S: 35, // 贴地滑行低于此速度即停稳
  VELOCITY_WINDOW_MS: 80, // 估算松手初速度的近期采样时间窗
  VELOCITY_STALE_MS: 60, // 松手前停顿达到此时长视为放稳，初速归零
  THROW_VELOCITY_SCALE: 0.65, // 鼠标手速到玩偶初速的阻尼缩放
  MAX_THROW_SPEED_PX_S: 1_650, // 缩放后的合速度上限，防止极端甩动穿出视野
  AIR_THROW_DEADZONE_PX_S: 260, // 半空松手低于此合速度视为静止放下，垂直落体
  SLIDE_MIN_VX_PX_S: 520, // 贴地横甩触发水平滑行的最小速度（缩放后）
  UPWARD_THROW_MIN_VY_PX_S: 420, // 贴地向上挑飞的最小向上速度（缩放后）
  HOP_CLEARANCE_PX: 10, // 自主跳上台阶时顶点高于目标台面的安全余量（px）
  HOP_DROP_VY_PX_S: -140, // 自主走下台阶边缘时的轻盈小跨步微跃初速（px/s）
  HOP_STEP_FORWARD_PX: 16, // 自主跨台阶时的基准横向步幅（px）
  HOP_EDGE_MARGIN_PX: 4, // 自主跨台阶落点距台沿的最小安全内缩（px）
  WALL_RESTITUTION: 0.54, // 撞击横轨左右侧壁或台阶立面的反弹速度保留比例
  CEILING_RESTITUTION: 0.35, // 撞击对话页顶壁的反弹速度保留比例
  WALL_IMPACT_WEIGHT: 0.85, // 撞壁法向速度折算到综合冲击的权重
  MAX_STEP_MS: 32, // 单帧物理积分最大步长，避免切页或掉帧瞬移
  MAX_FLIGHT_MS: 3_000, // 单次运动的最长收敛保险时间
  MAX_TILT_DEG: 14, // 拖拽与飞行时的最大视觉倾角
  DRAG_TILT_FACTOR: 0.45, // 拖拽单步横移到倾角的柔和换算系数
  FLIGHT_TILT_FACTOR: 0.012, // 水平飞行速度到倾角的换算系数
  BUMP_IMPACT_PX_S: 740, // 触发轻撞「哎呀」反应的综合冲击阈值（px/s）
  DIZZY_IMPACT_PX_S: 1_050, // 触发重摔眩晕的综合冲击阈值（px/s）
});

const FOOT_CENTER_OFFSET_PX = MASCOT_CANVAS_CSS_SIZE / 2; // 桌宠双脚中点相对左缘的水平偏移
const EMPTY_PLATFORMS: readonly MascotPlatform[] = Object.freeze([]); // 默认空平台表，避免缺省入参重复分配

/** 横轨坐标系内的单个可踩台阶（left/right 相对横轨左缘，top_y < 0 表示高出操作区顶边）。 */
export type MascotPlatform = Readonly<{
  left: number;
  right: number;
  top_y: number;
}>;

/** 自主跨台阶或脚下地形突变自适配的跳跃输入。 */
export type MascotHopInput = Readonly<{
  from_left: number; // 起跳前的横轨左偏移（px）
  from_y: number; // 起跳前的支撑面高度（≤ 0，px）
  target_y: number; // 目标支撑面高度（≤ 0，px）
  bounds: MascotFlightBounds; // 合法活动盒边界
  step_left?: number; // 自主走动跨入新台面时的步进横轨位（原地地形突变时省略）
  platforms?: readonly MascotPlatform[]; // 横向跨阶时用于挑选台面内侧安全落点
}>;

/** 拖拽轨迹中的单个时间位置样本（记录钳制后的桌宠真实坐标）。 */
export type PointerVelocitySample = Readonly<{
  x: number; // 横轨坐标（px）
  y: number; // 相对横轨顶边的竖直偏移（≤ 0，px）
  t: number; // performance.now() 采样时刻（ms）
}>;

/** 抛掷松手时的二维初速度（px/s，y 轴向下为正）。 */
export type MascotVelocity = Readonly<{
  vx: number;
  vy: number;
}>;

/** 运动可活动的盒边界：x ∈ [0, max_left]，offset_y ∈ [-max_lift_px, 0]。 */
export type MascotFlightBounds = Readonly<{
  max_left: number;
  max_lift_px: number;
}>;

/** 抛掷飞行与地面短滑期间的连续运动学状态快照。 */
export type MascotFlightState = Readonly<{
  left: number; // 当前横轨坐标（px）
  offset_y: number; // 当前竖直偏移（≤ 0，px）
  vx: number; // 水平速度（px/s）
  vy: number; // 竖直速度（px/s，向下为正）
  max_impact: number; // 本次运动累计的最大冲击速度（px/s）
  hit_wall: boolean; // 本次运动是否撞击过横轨左右侧壁
  elapsed_ms: number; // 已持续运动时长（ms）
}>;

/** 落地冲击分档：轻放安静、轻摔/撞壁不晕但有反馈、重摔/猛撞进眩晕。 */
export type MascotLandingImpact = "soft" | "bump" | "dizzy";

/** 推进单帧运动后的返回结果。 */
export type MascotFlightStep = Readonly<{
  state: MascotFlightState;
  landed: boolean;
}>;

/** 将数值钳制到 [min, max] 闭区间。 */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 将倾角钳制到允许的视觉摆动范围内。 */
export function clamp_mascot_tilt(deg: number): number {
  return clamp(deg, -MASCOT_PHYSICS.MAX_TILT_DEG, MASCOT_PHYSICS.MAX_TILT_DEG);
}

/** 查询横轨坐标处唯一合法且不穿模的支撑面高度（无平台覆盖时返回基础地面 0）。 */
export function resolve_ground_y(
  left: number,
  platforms: readonly MascotPlatform[] = EMPTY_PLATFORMS,
): number {
  const foot_x = left + FOOT_CENTER_OFFSET_PX;
  let ground_y = 0;
  for (const platform of platforms) {
    if (foot_x >= platform.left && foot_x <= platform.right && platform.top_y < ground_y) {
      ground_y = platform.top_y;
    }
  }
  return ground_y;
}

/** 查询下落阶段在当前脚底以下（含误差容限）的最高可落脚台面，实现单向平台穿越语义。 */
function resolve_landing_floor_y(
  left: number,
  current_y: number,
  platforms: readonly MascotPlatform[],
): number {
  const foot_x = left + FOOT_CENTER_OFFSET_PX;
  let floor_y = 0;
  for (const platform of platforms) {
    if (
      foot_x >= platform.left &&
      foot_x <= platform.right &&
      platform.top_y >= current_y - 1 &&
      platform.top_y < floor_y
    ) {
      floor_y = platform.top_y;
    }
  }
  return floor_y;
}

/** 水平步进撞上比当前脚底更高的台阶立面时，返回紧贴台阶外侧的合法坐标；无阻挡返回 null。 */
function find_blocking_step_left(
  prev_left: number,
  next_left: number,
  current_y: number,
  platforms: readonly MascotPlatform[],
): number | null {
  if (next_left === prev_left || platforms.length === 0) return null;
  const prev_foot = prev_left + FOOT_CENTER_OFFSET_PX;
  const next_foot = next_left + FOOT_CENTER_OFFSET_PX;
  let blocked_left: number | null = null;
  if (next_left > prev_left) {
    for (const platform of platforms) {
      if (platform.top_y < current_y && prev_foot < platform.left && next_foot >= platform.left) {
        const edge_left = platform.left - FOOT_CENTER_OFFSET_PX - 1;
        blocked_left = blocked_left === null ? edge_left : Math.min(blocked_left, edge_left);
      }
    }
  } else {
    for (const platform of platforms) {
      if (platform.top_y < current_y && prev_foot > platform.right && next_foot <= platform.right) {
        const edge_left = platform.right - FOOT_CENTER_OFFSET_PX + 1;
        blocked_left = blocked_left === null ? edge_left : Math.max(blocked_left, edge_left);
      }
    }
  }
  return blocked_left;
}

/** 计入空中水平阻尼，计算在 flight_s 内跨越水平距离 dx 所需的初速度。 */
function resolve_hop_vx(dx: number, flight_s: number): number {
  if (dx === 0 || flight_s <= 0) return 0;
  const drag = MASCOT_PHYSICS.AIR_DRAG_PER_S;
  return (dx * drag) / (1 - Math.exp(-drag * flight_s));
}

/** 在走动遇到台阶高度变化时，选取稳稳落在新台面内侧的安全横向落点。 */
function resolve_hop_target_left(
  from_left: number,
  step_left: number,
  target_y: number,
  max_left: number,
  platforms: readonly MascotPlatform[],
): number {
  const dir = Math.sign(step_left - from_left);
  if (dir === 0) return clamp(from_left, 0, max_left);
  const forward_px = Math.max(Math.abs(step_left - from_left), MASCOT_PHYSICS.HOP_STEP_FORWARD_PX);
  const desired = clamp(from_left + dir * forward_px, 0, max_left);
  if (resolve_ground_y(desired, platforms) === target_y) return desired;
  const margin = clamp(step_left + dir * MASCOT_PHYSICS.HOP_EDGE_MARGIN_PX, 0, max_left);
  if (resolve_ground_y(margin, platforms) === target_y) return margin;
  return clamp(step_left, 0, max_left);
}

/** 构造自主跳上台阶、走下台阶、原地被顶起或脚下平台消失下落的统一物理初态。 */
export function create_mascot_hop(input: MascotHopInput): MascotFlightState {
  const g = MASCOT_PHYSICS.GRAVITY_PX_S2;
  const max_left = input.bounds.max_left;
  const max_lift_px = input.bounds.max_lift_px;
  const clamped_from_left = clamp(input.from_left, 0, max_left);
  const clamped_from_y = clamp(input.from_y, -max_lift_px, 0);
  const clamped_target_y = clamp(input.target_y, -max_lift_px, 0);
  const has_step = input.step_left !== undefined && input.step_left !== input.from_left;
  const clamped_step_left = has_step ? clamp(input.step_left!, 0, max_left) : clamped_from_left;
  const target_left = has_step
    ? resolve_hop_target_left(
        clamped_from_left,
        clamped_step_left,
        input.target_y,
        max_left,
        input.platforms ?? EMPTY_PLATFORMS,
      )
    : clamped_from_left;
  // 走下台阶从已迈出边缘的 step_left 起跳，避免窄边距大落差时微跃回落重新踩回原台阶。
  const launch_left =
    has_step && clamped_target_y > clamped_from_y ? clamped_step_left : clamped_from_left;
  const dx = target_left - launch_left;

  let vx = 0;
  let vy = 0;
  if (clamped_target_y < clamped_from_y) {
    // 向上跳台阶或原地被新平台顶起：顶点越过目标台面安全余量，确保下落期稳稳踩实。
    const peak_y = Math.max(-max_lift_px, clamped_target_y - MASCOT_PHYSICS.HOP_CLEARANCE_PX);
    const up_h = clamped_from_y - peak_y;
    const down_h = clamped_target_y - peak_y;
    vy = -Math.sqrt(2 * g * up_h);
    const flight_s = Math.abs(vy) / g + Math.sqrt((2 * down_h) / g);
    vx = resolve_hop_vx(dx, flight_s);
  } else if (dx !== 0) {
    // 自主走出台阶边缘：轻盈小跨步跃下，比生硬垂直坠落更灵动。
    vy = MASCOT_PHYSICS.HOP_DROP_VY_PX_S;
    const drop_h = clamped_target_y - clamped_from_y;
    const flight_s = (Math.abs(vy) + Math.sqrt(vy * vy + 2 * g * drop_h)) / g;
    vx = resolve_hop_vx(dx, flight_s);
  }

  return {
    left: launch_left,
    offset_y: clamped_from_y,
    vx,
    vy,
    max_impact: 0,
    hit_wall: false,
    elapsed_ms: 0,
  };
}

/** 仅保留时间窗内必要的近期轨迹点，避免高刷指针下硬截条数缩水采样窗口。 */
export function record_velocity_sample(
  samples: readonly PointerVelocitySample[],
  sample: PointerVelocitySample,
): PointerVelocitySample[] {
  const cutoff = sample.t - MASCOT_PHYSICS.VELOCITY_WINDOW_MS * 2;
  const kept = samples.filter((item) => item.t >= cutoff);
  kept.push(sample);
  return kept;
}

/**
 * 根据桌宠真实轨迹与松手时刻估算带阻尼的初速度：
 * 松手前停顿时间直接计入分母平滑衰减，超时直接归零，杜绝「放稳再松手却乱飞」。
 */
export function estimate_throw_velocity(
  samples: readonly PointerVelocitySample[],
  release_t: number,
): MascotVelocity {
  if (samples.length < 2) return { vx: 0, vy: 0 };
  const latest = samples[samples.length - 1]!;
  if (release_t - latest.t >= MASCOT_PHYSICS.VELOCITY_STALE_MS) {
    return { vx: 0, vy: 0 };
  }

  // 选取时间窗内最早样本作锚点，避免把窗外停顿前的旧时间戳拉进来稀释甩手速度。
  const window_start = release_t - MASCOT_PHYSICS.VELOCITY_WINDOW_MS;
  let anchor = samples[samples.length - 2]!;
  for (let i = samples.length - 2; i >= 0; i--) {
    const candidate = samples[i]!;
    if (candidate.t < window_start) break;
    anchor = candidate;
  }

  // 将松手前停驻时间并入分母，停顿越久估算速度越趋近于 0。
  const span_ms = release_t - anchor.t;
  if (span_ms <= 0) return { vx: 0, vy: 0 };

  const factor = (1_000 * MASCOT_PHYSICS.THROW_VELOCITY_SCALE) / span_ms;
  let vx = (latest.x - anchor.x) * factor;
  let vy = (latest.y - anchor.y) * factor;
  const speed = Math.hypot(vx, vy);
  if (speed > MASCOT_PHYSICS.MAX_THROW_SPEED_PX_S) {
    const clamp_scale = MASCOT_PHYSICS.MAX_THROW_SPEED_PX_S / speed;
    vx *= clamp_scale;
    vy *= clamp_scale;
  }
  return { vx, vy };
}

/**
 * 判断松手后是否需要进入抛物线飞行或贴地滑行，并构造初始运动态；
 * 贴面普通挪位直接返回 null，绝不误判为向上抛起。
 */
export function create_mascot_flight(
  left: number,
  offset_y: number,
  velocity: MascotVelocity,
  bounds: MascotFlightBounds,
  platforms: readonly MascotPlatform[] = EMPTY_PLATFORMS,
): MascotFlightState | null {
  const clamped_left = clamp(left, 0, bounds.max_left);
  const ground_y = resolve_ground_y(clamped_left, platforms);
  const clamped_offset_y = clamp(offset_y, -bounds.max_lift_px, ground_y);
  let init_offset_y = clamped_offset_y;
  let init_vx = velocity.vx;
  let init_vy = velocity.vy;

  if (clamped_offset_y < ground_y - 1) {
    // 半空低速松手视为稳妥放下，抹去残余手抖速度改为垂直自然落体。
    if (Math.hypot(velocity.vx, velocity.vy) < MASCOT_PHYSICS.AIR_THROW_DEADZONE_PX_S) {
      init_vx = 0;
      init_vy = 0;
    }
  } else if (velocity.vy <= -MASCOT_PHYSICS.UPWARD_THROW_MIN_VY_PX_S) {
    // 贴面明确向上挑飞，保留原始速度进入抛物线。
  } else if (Math.abs(velocity.vx) >= MASCOT_PHYSICS.SLIDE_MIN_VX_PX_S) {
    // 贴面用力横甩仅触发水平惯性滑行，不凭空起跳。
    init_offset_y = ground_y;
    init_vy = 0;
  } else {
    return null;
  }

  return {
    left: clamped_left,
    offset_y: init_offset_y,
    vx: init_vx,
    vy: init_vy,
    max_impact: 0,
    hit_wall: false,
    elapsed_ms: 0,
  };
}

/** 推进单帧 2D 抛物线与贴面短滑，统一处理单向平台落脚、台阶立面反弹、侧壁/顶壁反弹与停稳判定。 */
export function step_mascot_flight(
  current: MascotFlightState,
  dt_ms: number,
  bounds: MascotFlightBounds,
  platforms: readonly MascotPlatform[] = EMPTY_PLATFORMS,
): MascotFlightStep {
  const clamped_dt_ms = clamp(dt_ms, 0, MASCOT_PHYSICS.MAX_STEP_MS);
  const dt_s = clamped_dt_ms / 1_000;

  let { left, offset_y, vx, vy, max_impact, hit_wall } = current;
  const elapsed_ms = current.elapsed_ms + clamped_dt_ms;
  const start_floor_y = resolve_landing_floor_y(left, offset_y, platforms);
  const airborne = offset_y < start_floor_y || vy < 0;

  // Step 1：按空中阻尼或贴面滑行更新水平速度与坐标，非上升期撞击高台阶立面时弹性反弹。
  const prev_left = left;
  const prev_vy = vy;
  if (airborne) {
    vx *= Math.max(0, 1 - MASCOT_PHYSICS.AIR_DRAG_PER_S * dt_s);
    vy += MASCOT_PHYSICS.GRAVITY_PX_S2 * dt_s;
  }
  const candidate_left = left + vx * dt_s;
  const blocked_step_left =
    vy >= 0 ? find_blocking_step_left(prev_left, candidate_left, offset_y, platforms) : null;
  if (blocked_step_left !== null) {
    left = clamp(blocked_step_left, 0, bounds.max_left);
    max_impact = Math.max(max_impact, Math.abs(vx) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
    vx = -vx * MASCOT_PHYSICS.WALL_RESTITUTION;
    hit_wall = true;
  } else {
    left = candidate_left;
  }

  if (!airborne && blocked_step_left === null) {
    const decel = MASCOT_PHYSICS.GROUND_FRICTION_PX_S2 * dt_s;
    vx = Math.abs(vx) <= decel ? 0 : vx - Math.sign(vx) * decel;
  }

  // 横轨左右侧壁弹性反弹（先钳位合法水平坐标，再判定脚下支撑面）。
  if (left < 0) {
    left = 0;
    max_impact = Math.max(max_impact, Math.abs(vx) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
    vx = Math.abs(vx) * MASCOT_PHYSICS.WALL_RESTITUTION;
    hit_wall = true;
  } else if (left > bounds.max_left) {
    left = bounds.max_left;
    max_impact = Math.max(max_impact, Math.abs(vx) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
    vx = -Math.abs(vx) * MASCOT_PHYSICS.WALL_RESTITUTION;
    hit_wall = true;
  }

  // Step 2：空中按速度中点积分竖直位移（恒定重力下与步长无关精确到顶点），并执行单向平台触地检测。
  const floor_y = resolve_landing_floor_y(left, offset_y, platforms);
  if (airborne) {
    offset_y += (prev_vy + vy) * 0.5 * dt_s;

    // 撞击对话页顶边安全界：向下弹回，防止顶出容器被裁切。
    if (offset_y < -bounds.max_lift_px) {
      offset_y = -bounds.max_lift_px;
      max_impact = Math.max(max_impact, Math.abs(vy) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
      vy = Math.abs(vy) * MASCOT_PHYSICS.CEILING_RESTITUTION;
    }

    // 触及下方支撑面：记录落地垂直冲击，吃掉部分水平动量后过渡到贴面短滑。
    if (vy >= 0 && offset_y >= floor_y) {
      offset_y = floor_y;
      max_impact = Math.max(max_impact, Math.abs(vy));
      vy = 0;
      vx *= MASCOT_PHYSICS.GROUND_LAND_VX_RETAIN;
    }
  }

  const on_ground = offset_y >= floor_y && vy >= 0;
  const landed =
    elapsed_ms >= MASCOT_PHYSICS.MAX_FLIGHT_MS ||
    (on_ground && Math.abs(vx) <= MASCOT_PHYSICS.GROUND_STOP_VX_PX_S);
  if (landed) {
    offset_y = resolve_ground_y(left, platforms);
    max_impact = Math.max(max_impact, Math.abs(vy));
    vx = 0;
    vy = 0;
  }

  return {
    state: { left, offset_y, vx, vy, max_impact, hit_wall, elapsed_ms },
    landed,
  };
}

/** 按综合冲击速度与是否撞壁判定落地反馈档位。 */
export function resolve_landing_impact(max_impact: number, hit_wall: boolean): MascotLandingImpact {
  if (max_impact >= MASCOT_PHYSICS.DIZZY_IMPACT_PX_S) return "dizzy";
  if (hit_wall || max_impact >= MASCOT_PHYSICS.BUMP_IMPACT_PX_S) return "bump";
  return "soft";
}
