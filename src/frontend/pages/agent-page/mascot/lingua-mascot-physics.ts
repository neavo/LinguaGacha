/** 灵瓜娘抛掷、碰壁反弹、地面滑停与冲击分档物理常量。 */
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
  WALL_RESTITUTION: 0.54, // 撞击横轨左右侧壁的反弹速度保留比例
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

/** 将倾角钳制到允许的视觉摆动范围内。 */
export function clamp_mascot_tilt(deg: number): number {
  return Math.max(-MASCOT_PHYSICS.MAX_TILT_DEG, Math.min(MASCOT_PHYSICS.MAX_TILT_DEG, deg));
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
 * 贴地普通挪位直接返回 null，绝不误判为向上抛起。
 */
export function create_mascot_flight(
  left: number,
  offset_y: number,
  velocity: MascotVelocity,
  bounds: MascotFlightBounds,
): MascotFlightState | null {
  const clamped_left = Math.max(0, Math.min(bounds.max_left, left));
  const clamped_offset_y = Math.max(-bounds.max_lift_px, Math.min(0, offset_y));
  let init_offset_y = clamped_offset_y;
  let init_vx = velocity.vx;
  let init_vy = velocity.vy;

  if (clamped_offset_y < -1) {
    // 半空低速松手视为稳妥放下，抹去残余手抖速度改为垂直自然落体。
    if (Math.hypot(velocity.vx, velocity.vy) < MASCOT_PHYSICS.AIR_THROW_DEADZONE_PX_S) {
      init_vx = 0;
      init_vy = 0;
    }
  } else if (velocity.vy <= -MASCOT_PHYSICS.UPWARD_THROW_MIN_VY_PX_S) {
    // 贴地明确向上挑飞，保留原始速度进入抛物线。
  } else if (Math.abs(velocity.vx) >= MASCOT_PHYSICS.SLIDE_MIN_VX_PX_S) {
    // 贴地用力横甩仅触发水平惯性滑行，不凭空起跳。
    init_offset_y = 0;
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

/** 推进单帧 2D 抛物线与贴地短滑，处理空气阻力、侧壁/顶壁反弹、地面摩擦与停稳判定。 */
export function step_mascot_flight(
  current: MascotFlightState,
  dt_ms: number,
  bounds: MascotFlightBounds,
): MascotFlightStep {
  const clamped_dt_ms = Math.max(0, Math.min(MASCOT_PHYSICS.MAX_STEP_MS, dt_ms));
  const dt_s = clamped_dt_ms / 1_000;

  let { left, offset_y, vx, vy, max_impact, hit_wall } = current;
  const elapsed_ms = current.elapsed_ms + clamped_dt_ms;

  if (offset_y < 0 || vy < 0) {
    vx *= Math.max(0, 1 - MASCOT_PHYSICS.AIR_DRAG_PER_S * dt_s);
    vy += MASCOT_PHYSICS.GRAVITY_PX_S2 * dt_s;
    left += vx * dt_s;
    offset_y += vy * dt_s;

    // 撞击对话页顶边安全界：向下弹回，防止顶出容器被裁切。
    if (offset_y < -bounds.max_lift_px) {
      offset_y = -bounds.max_lift_px;
      max_impact = Math.max(max_impact, Math.abs(vy) * MASCOT_PHYSICS.WALL_IMPACT_WEIGHT);
      vy = Math.abs(vy) * MASCOT_PHYSICS.CEILING_RESTITUTION;
    }

    // 首次触及横轨：记录落地垂直冲击，吃掉部分水平动量后过渡到贴地短滑。
    if (offset_y >= 0) {
      offset_y = 0;
      max_impact = Math.max(max_impact, Math.abs(vy));
      vy = 0;
      vx *= MASCOT_PHYSICS.GROUND_LAND_VX_RETAIN;
    }
  } else {
    // 贴地短滑阶段：恒定摩擦减速，平滑刹停不急刹。
    left += vx * dt_s;
    const decel = MASCOT_PHYSICS.GROUND_FRICTION_PX_S2 * dt_s;
    vx = Math.abs(vx) <= decel ? 0 : vx - Math.sign(vx) * decel;
  }

  // 空中与贴地滑行共用横轨左右侧壁弹性反弹。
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

  const on_ground = offset_y >= 0 && vy >= 0;
  const landed =
    elapsed_ms >= MASCOT_PHYSICS.MAX_FLIGHT_MS ||
    (on_ground && Math.abs(vx) <= MASCOT_PHYSICS.GROUND_STOP_VX_PX_S);
  if (landed) {
    offset_y = 0;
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
