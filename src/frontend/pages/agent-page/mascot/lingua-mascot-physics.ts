import { MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-art";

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
  HOP_EDGE_MARGIN_PX: 6, // 自主跨台阶落点距安全区边沿的最小内缩（px），覆盖最大步长积分误差
  WALL_RESTITUTION: 0.54, // 撞击横轨左右侧壁或台阶立面的反弹速度保留比例
  CEILING_RESTITUTION: 0.35, // 撞击对话页顶壁的反弹速度保留比例
  WALL_IMPACT_WEIGHT: 0.85, // 撞壁法向速度折算到综合冲击的权重
  FLOOR_TOLERANCE_PX: 1, // 脚底与台面相差一个像素时仍按贴面处理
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

/** 横轨上允许桌宠平稳驻留的闭区间（0 <= min <= max <= max_left）。 */
export type MascotLeftRange = Readonly<{
  min: number;
  max: number;
}>;

/** 自主跨台阶或脚下地形突变自适配的跳跃输入。 */
export type MascotHopInput = Readonly<{
  from_left: number; // 起跳前的横轨左偏移（px）
  from_y: number; // 起跳前的支撑面高度（≤ 0，px）
  target_left: number; // 目标落脚横轨左偏移（px）
  target_y: number; // 目标支撑面高度（≤ 0，px）
  bounds: MascotFlightBounds; // 合法活动盒边界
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
  on_ground: boolean; // 已触及支撑面，包括尚未停稳的贴面滑行。
  landed: boolean; // 本次运动已结束，可以结算落点。
}>;

/** 将数值钳制到 [min, max] 闭区间。 */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 将倾角钳制到允许的视觉摆动范围内。 */
export function clamp_mascot_tilt(deg: number): number {
  return clamp(deg, -MASCOT_PHYSICS.MAX_TILT_DEG, MASCOT_PHYSICS.MAX_TILT_DEG);
}

/** 判定灵瓜娘整张画布宽度是否与目标平台在水平方向发生重叠。 */
function is_body_overlapping_platform(left: number, platform: MascotPlatform): boolean {
  return left + MASCOT_CANVAS_CSS_SIZE > platform.left && left < platform.right;
}

/** 脚心决定支撑面。飞行时只看上一帧脚下的平台，允许从下方穿过台面。 */
export function resolve_ground_y(
  left: number,
  platforms: readonly MascotPlatform[],
  min_y = Number.NEGATIVE_INFINITY,
): number {
  const foot_x = left + FOOT_CENTER_OFFSET_PX;
  let ground_y = 0;
  for (const platform of platforms) {
    if (
      foot_x >= platform.left &&
      foot_x <= platform.right &&
      platform.top_y >= min_y &&
      platform.top_y < ground_y
    ) {
      ground_y = platform.top_y;
    }
  }
  return ground_y;
}

/** 拖拽时整张画布都要避开卡片，身体触及侧面就抬到台顶。 */
export function resolve_drag_floor_y(left: number, platforms: readonly MascotPlatform[]): number {
  let floor_y = 0;
  for (const platform of platforms) {
    if (is_body_overlapping_platform(left, platform) && platform.top_y < floor_y) {
      floor_y = platform.top_y;
    }
  }
  return floor_y;
}

/**
 * 脚心踩到的台面必须与画布覆盖的最高台面齐平。
 * 只有画布边缘或脚心越过平台边缘时，支撑和遮挡关系才会变化。
 */
export function resolve_valid_left_ranges(
  max_left: number,
  platforms: readonly MascotPlatform[],
): readonly MascotLeftRange[] {
  const cuts = new Set([0, max_left]);
  for (const platform of platforms) {
    for (const edge of [
      platform.left - MASCOT_CANVAS_CSS_SIZE,
      platform.left - FOOT_CENTER_OFFSET_PX,
      platform.right - FOOT_CENTER_OFFSET_PX,
      platform.right,
    ]) {
      if (edge > 0 && edge < max_left) cuts.add(edge);
    }
  }

  const edges = [...cuts].sort((a, b) => a - b);
  const ranges: MascotLeftRange[] = [];
  const can_stand = (left: number) =>
    resolve_ground_y(left, platforms) === resolve_drag_floor_y(left, platforms);
  for (const [i, min] of edges.entries()) {
    const end = edges[i + 1];
    // 两侧都被挡住时，分界点本身仍可能恰好容纳整张画布。
    const max = end !== undefined && can_stand((min + end) / 2) ? end : min;
    const prev = ranges.at(-1);
    if (prev?.max === min) {
      ranges[ranges.length - 1] = { min: prev.min, max };
    } else if (max > min || can_stand(min)) {
      ranges.push({ min, max });
    }
  }
  return ranges;
}

/** 停在最近的合法位置，等距时优先上台。 */
export function resolve_settled_left(
  left: number,
  max_left: number,
  platforms: readonly MascotPlatform[],
  ranges = resolve_valid_left_ranges(max_left, platforms),
): number {
  let best = clamp(left, 0, max_left); // 极窄横轨可能没有可站位置。
  let distance = Number.POSITIVE_INFINITY;
  for (const { min, max } of ranges) {
    const candidate = clamp(left, min, max);
    const gap = Math.abs(candidate - left);
    if (gap === 0) return left;
    if (
      gap < distance ||
      (gap === distance &&
        resolve_ground_y(candidate, platforms) < resolve_ground_y(best, platforms))
    ) {
      best = candidate;
      distance = gap;
    }
  }
  return best;
}

/** 按整张画布身体宽度判定水平步进撞击更高台阶立面，返回紧贴台阶外侧的合法坐标；无阻挡返回 null。 */
function find_blocking_step_left(
  prev_left: number,
  next_left: number,
  current_y: number,
  platforms: readonly MascotPlatform[],
): number | null {
  if (next_left === prev_left || platforms.length === 0) return null;
  const prev_right = prev_left + MASCOT_CANVAS_CSS_SIZE;
  const next_right = next_left + MASCOT_CANVAS_CSS_SIZE;
  let blocked_left: number | null = null;
  if (next_left > prev_left) {
    for (const platform of platforms) {
      if (platform.top_y < current_y && prev_right <= platform.left && next_right > platform.left) {
        const edge_left = platform.left - MASCOT_CANVAS_CSS_SIZE;
        blocked_left = blocked_left === null ? edge_left : Math.min(blocked_left, edge_left);
      }
    }
  } else {
    for (const platform of platforms) {
      if (platform.top_y < current_y && prev_left >= platform.right && next_left < platform.right) {
        const edge_left = platform.right;
        blocked_left = blocked_left === null ? edge_left : Math.max(blocked_left, edge_left);
      }
    }
  }
  return blocked_left;
}

/** 下落穿过平台顶面高度但双脚在台外时，顺桌角滑向安全外侧；外侧放不下身体时扶上台沿。 */
function resolve_corner_deflection(
  left: number,
  min_y: number,
  next_y: number,
  floor_y: number,
  max_left: number,
  platforms: readonly MascotPlatform[],
): Readonly<{ left: number; slide: -1 | 0 | 1 }> | null {
  let corner: MascotPlatform | null = null;
  for (const platform of platforms) {
    if (
      min_y <= platform.top_y &&
      next_y > platform.top_y &&
      platform.top_y < floor_y &&
      is_body_overlapping_platform(left, platform) &&
      (corner === null || platform.top_y < corner.top_y)
    ) {
      corner = platform;
    }
  }
  if (corner === null) return null;

  const foot_x = left + FOOT_CENTER_OFFSET_PX;
  const side: -1 | 1 = foot_x < corner.left ? -1 : 1;
  const outer = side < 0 ? corner.left - MASCOT_CANVAS_CSS_SIZE : corner.right;
  // 一帧可能越过两级台面。按擦过桌角时的高度检查侧面，避免把下一级误当成墙。
  if (outer >= 0 && outer <= max_left && resolve_drag_floor_y(outer, platforms) >= corner.top_y) {
    return { left: outer, slide: side };
  }
  const ledge = clamp((side < 0 ? corner.left : corner.right) - FOOT_CENTER_OFFSET_PX, 0, max_left);
  return { left: ledge, slide: 0 };
}

/** 计入空中水平阻尼，计算在 flight_s 内跨越水平距离 dx 所需的初速度。 */
function resolve_hop_vx(dx: number, flight_s: number): number {
  if (dx === 0 || flight_s <= 0) return 0;
  const drag = MASCOT_PHYSICS.AIR_DRAG_PER_S;
  return (dx * drag) / (1 - Math.exp(-drag * flight_s));
}

/** 跨到前方相邻的停靠区。过渡带至少有半张画布宽，落点再内收以抵消逐帧积分误差。 */
export function resolve_step_hop_target(
  from_left: number,
  direction: -1 | 1,
  ranges: readonly MascotLeftRange[],
): number | null {
  const margin = MASCOT_PHYSICS.HOP_EDGE_MARGIN_PX;
  if (direction > 0) {
    const next = ranges.find((range) => range.min > from_left);
    return next ? Math.min(next.min + margin, next.max) : null;
  }
  const next = ranges.findLast((range) => range.max < from_left);
  return next ? Math.max(next.max - margin, next.min) : null;
}

/** 构造自主跳上台阶、走下台阶、原地被顶起或脚下平台消失下落的统一物理初态。 */
export function create_mascot_hop(input: MascotHopInput): MascotFlightState {
  const g = MASCOT_PHYSICS.GRAVITY_PX_S2;
  const max_left = input.bounds.max_left;
  const max_lift_px = input.bounds.max_lift_px;
  const from_left = clamp(input.from_left, 0, max_left);
  const target_left = clamp(input.target_left, 0, max_left);
  const from_y = clamp(input.from_y, -max_lift_px, 0);
  const target_y = clamp(input.target_y, -max_lift_px, 0);
  const dx = target_left - from_left;

  let vx = 0;
  let vy = 0;
  if (target_y < from_y) {
    // 向上跳台阶或原地被新平台顶起：顶点越过目标台面安全余量，确保下落期稳稳踩实。
    const peak_y = Math.max(-max_lift_px, target_y - MASCOT_PHYSICS.HOP_CLEARANCE_PX);
    const up_h = from_y - peak_y;
    const down_h = target_y - peak_y;
    vy = -Math.sqrt(2 * g * up_h);
    const flight_s = Math.abs(vy) / g + Math.sqrt((2 * down_h) / g);
    vx = resolve_hop_vx(dx, flight_s);
  } else if (dx !== 0) {
    // 自主走出台阶边缘：轻盈小跨步跃下，比生硬垂直坠落更灵动。
    vy = MASCOT_PHYSICS.HOP_DROP_VY_PX_S;
    const drop_h = target_y - from_y;
    const flight_s = (Math.abs(vy) + Math.sqrt(vy * vy + 2 * g * drop_h)) / g;
    vx = resolve_hop_vx(dx, flight_s);
  }

  return {
    left: from_left,
    offset_y: from_y,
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

  if (clamped_offset_y < ground_y - MASCOT_PHYSICS.FLOOR_TOLERANCE_PX) {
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
  const min_y = offset_y - MASCOT_PHYSICS.FLOOR_TOLERANCE_PX;
  const start_floor_y = resolve_ground_y(left, platforms, min_y);
  const airborne = offset_y < start_floor_y || vy < 0;

  // 上升时允许穿过平台，平移和下落时才检查侧面碰撞。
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

  // 水平移动后重新检查脚下支撑，竖直位移用帧首和帧末的平均速度计算。
  let floor_y = resolve_ground_y(left, platforms, min_y);
  if (airborne) {
    offset_y += (prev_vy + vy) * 0.5 * dt_s;

    // 撞击对话页顶边安全界：向下弹回，防止顶出容器被裁切。
    if (offset_y < -bounds.max_lift_px) {
      offset_y = -bounds.max_lift_px;
      max_impact = Math.max(max_impact, Math.abs(vy) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
      vy = Math.abs(vy) * MASCOT_PHYSICS.CEILING_RESTITUTION;
    }

    if (vy >= 0) {
      const deflected = resolve_corner_deflection(
        left,
        min_y,
        offset_y,
        floor_y,
        bounds.max_left,
        platforms,
      );
      if (deflected !== null) {
        left = deflected.left;
        floor_y = resolve_ground_y(left, platforms, min_y);
        // 滑离桌角后抹去朝向台阶内侧的水平速度，避免下一帧反向钻回侧面。
        if (vx * deflected.slide < 0) {
          vx = 0;
        }
      }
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
    left = resolve_settled_left(left, bounds.max_left, platforms);
    offset_y = resolve_ground_y(left, platforms);
    max_impact = Math.max(max_impact, Math.abs(vy));
    vx = 0;
    vy = 0;
  }

  return {
    state: { left, offset_y, vx, vy, max_impact, hit_wall, elapsed_ms },
    on_ground: landed || on_ground, // 超时结算也会把位置校正到支撑面。
    landed,
  };
}

/** 按综合冲击速度与是否撞壁判定落地反馈档位。 */
export function resolve_landing_impact(max_impact: number, hit_wall: boolean): MascotLandingImpact {
  if (max_impact >= MASCOT_PHYSICS.DIZZY_IMPACT_PX_S) return "dizzy";
  if (hit_wall || max_impact >= MASCOT_PHYSICS.BUMP_IMPACT_PX_S) return "bump";
  return "soft";
}
