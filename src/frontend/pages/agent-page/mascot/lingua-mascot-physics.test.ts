import { describe, expect, it } from "vitest";
import { MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-art";
import {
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
  type MascotPlatform,
  type PointerVelocitySample,
} from "./lingua-mascot-physics";

const BOUNDS: MascotFlightBounds = { max_left: 400, max_lift_px: 260 };

/** 按指定步长连续推进物理模拟直到落地停稳，返回最终步进快照。 */
function run_until_landed(
  initial: NonNullable<ReturnType<typeof create_mascot_flight>>,
  bounds: MascotFlightBounds = BOUNDS,
  platforms: readonly MascotPlatform[] = [],
  dt_ms = 16,
) {
  let current = initial;
  for (let i = 0; i < 300; i++) {
    const step = step_mascot_flight(current, dt_ms, bounds, platforms);
    if (step.landed) return step;
    current = step.state;
  }
  throw new Error("运动模拟未在预期步数内停稳");
}

describe("lingua-mascot-physics", () => {
  it("初速估算具备方向阻尼、停顿衰减、超时归零、瞄准窗隔离与极速封顶", () => {
    let samples: PointerVelocitySample[] = [];
    samples = record_velocity_sample(samples, { x: 100, y: 0, t: 100 });
    samples = record_velocity_sample(samples, { x: 140, y: -20, t: 140 });
    samples = record_velocity_sample(samples, { x: 180, y: -40, t: 180 });

    const immediate = estimate_throw_velocity(samples, 180);
    expect(immediate.vx).toBeGreaterThan(0);
    expect(immediate.vx).toBeLessThan(1_000); // 经手速阻尼压缩，不 1:1 发飘
    expect(immediate.vy).toBeLessThan(0);

    // 松手前略微停顿 40ms，分母拉长使速度显著衰减；达到过期窗则归零。
    const paused = estimate_throw_velocity(samples, 220);
    expect(Math.abs(paused.vx)).toBeLessThan(Math.abs(immediate.vx));
    expect(estimate_throw_velocity(samples, 180 + MASCOT_PHYSICS.VELOCITY_STALE_MS)).toEqual({
      vx: 0,
      vy: 0,
    });

    // 先停顿瞄准 100ms 再短促猛甩，不应被窗外旧停顿点稀释速度。
    const aimed: PointerVelocitySample[] = [
      { x: 0, y: 0, t: 0 },
      { x: 100, y: 0, t: 40 },
      { x: 100, y: 0, t: 140 },
      { x: 40, y: 0, t: 180 },
    ];
    expect(Math.abs(estimate_throw_velocity(aimed, 180).vx)).toBeGreaterThanOrEqual(
      MASCOT_PHYSICS.SLIDE_MIN_VX_PX_S,
    );

    // 超高速移动时合速度受上限封顶。
    const fast = estimate_throw_velocity(
      [
        { x: 0, y: 0, t: 10 },
        { x: 400, y: -400, t: 20 },
      ],
      20,
    );
    expect(Math.hypot(fast.vx, fast.vy)).toBeLessThanOrEqual(
      MASCOT_PHYSICS.MAX_THROW_SPEED_PX_S + 1e-6,
    );
  });

  it("普通贴地挪位与轻微上抖绝不误起飞，半空低速放下归零直落，贴地猛甩仅水平滑行反弹", () => {
    expect(create_mascot_flight(120, 0, { vx: 380, vy: -120 }, BOUNDS)).toBeNull();

    const gentle_drop = create_mascot_flight(120, -80, { vx: 150, vy: -80 }, BOUNDS)!;
    expect(gentle_drop.vx).toBe(0);
    expect(gentle_drop.vy).toBe(0);

    const slide = create_mascot_flight(340, 0, { vx: 800, vy: 0 }, BOUNDS)!;
    expect(slide.offset_y).toBe(0);
    expect(slide.vy).toBe(0);
    expect(step_mascot_flight(gentle_drop, 16, BOUNDS).on_ground).toBe(false);
    const sliding = step_mascot_flight(slide, 16, BOUNDS);
    expect(sliding.on_ground).toBe(true);
    expect(sliding.landed).toBe(false);
    const stopped = run_until_landed(slide);
    expect(stopped.state.hit_wall).toBe(true);
    expect(stopped.state.offset_y).toBe(0);
    expect(stopped.state.left).toBeLessThan(BOUNDS.max_left);
    expect(resolve_landing_impact(stopped.state.max_impact, stopped.state.hit_wall)).toBe("bump");
  });

  it("高速斜抛撞顶壁与侧壁始终不越界，并按综合冲击分三档结算", () => {
    const hard_throw = create_mascot_flight(350, -200, { vx: 1_500, vy: -1_200 }, BOUNDS)!;
    // 超时强制落地时，触地标记必须与校正后的落点一致。
    const timeout = { ...hard_throw, elapsed_ms: MASCOT_PHYSICS.MAX_FLIGHT_MS - 16 };
    expect(step_mascot_flight(timeout, 16, BOUNDS)).toMatchObject({
      landed: true,
      on_ground: true,
    });
    let current = hard_throw;
    let seen_ceiling_clamp = false;
    let seen_wall_bounce = false;
    for (let i = 0; i < 300; i++) {
      const step = step_mascot_flight(current, 16, BOUNDS);
      expect(step.state.left).toBeGreaterThanOrEqual(0);
      expect(step.state.left).toBeLessThanOrEqual(BOUNDS.max_left);
      expect(step.state.offset_y).toBeGreaterThanOrEqual(-BOUNDS.max_lift_px);
      expect(step.state.offset_y).toBeLessThanOrEqual(0);
      if (step.state.offset_y === -BOUNDS.max_lift_px) seen_ceiling_clamp = true;
      if (step.state.hit_wall) seen_wall_bounce = true;
      current = step.state;
      if (step.landed) break;
    }
    expect(seen_ceiling_clamp).toBe(true);
    expect(seen_wall_bounce).toBe(true);
    expect(resolve_landing_impact(current.max_impact, current.hit_wall)).toBe("dizzy");

    // 冲击分档边界：未撞壁低速安静、撞壁保底轻撞、高速眩晕。
    expect(resolve_landing_impact(200, false)).toBe("soft");
    expect(resolve_landing_impact(200, true)).toBe("bump");
    expect(resolve_landing_impact(MASCOT_PHYSICS.DIZZY_IMPACT_PX_S, false)).toBe("dizzy");
  });

  const platforms: readonly MascotPlatform[] = [
    { left: 72, right: 380, top_y: -36 }, // 队列
    { left: 160, right: 280, top_y: -72 }, // 状态条
  ];
  const narrow_queue = [{ left: 32, right: 440, top_y: -36 }];
  const ranges = resolve_valid_left_ranges(BOUNDS.max_left, platforms);

  it("站立时脚心踩实，拖拽时画布碰到侧面就抬升", () => {
    expect(ranges).toEqual([
      { min: 0, max: 16 },
      { min: 44, max: 104 },
      { min: 132, max: 252 },
      { min: 280, max: 352 },
      { min: 380, max: 400 },
    ]);
    expect(resolve_settled_left(30, BOUNDS.max_left, platforms)).toBe(44); // 等距 14px 时优先更高台面
    expect(resolve_drag_floor_y(16, platforms)).toBe(0);
    expect(resolve_drag_floor_y(24, platforms)).toBe(-36);
    expect(resolve_drag_floor_y(120, platforms)).toBe(-72);
  });

  it("自主走动能跨上状态条再跳回队列，遇到放不下画布的窄缝就收步", () => {
    // 上跳在 20ms 步长下会因积分误差滑回原处，下跳覆盖最大帧间隔。
    const hop = (from_left: number, direction: -1 | 1, dt_ms: number) => {
      const target_left = resolve_step_hop_target(from_left, direction, ranges)!;
      const initial = create_mascot_hop({
        from_left,
        from_y: resolve_ground_y(from_left, platforms),
        target_left,
        target_y: resolve_ground_y(target_left, platforms),
        bounds: BOUNDS,
      });
      return run_until_landed(initial, BOUNDS, platforms, dt_ms).state;
    };
    expect(hop(104, 1, 20).offset_y).toBe(-72);
    expect(hop(132, -1, MASCOT_PHYSICS.MAX_STEP_MS).offset_y).toBe(-36);
    expect(
      resolve_step_hop_target(4, -1, resolve_valid_left_ranges(BOUNDS.max_left, narrow_queue)),
    ).toBeNull();
  });

  it("横甩撞到卡片侧面会反弹，从台顶滑出后能越过队列落地", () => {
    const step_hit = create_mascot_flight(0, 0, { vx: 700, vy: 0 }, BOUNDS, platforms)!;
    const hit_result = run_until_landed(step_hit, BOUNDS, platforms);
    expect(hit_result.state.hit_wall).toBe(true);
    expect(hit_result.state.offset_y).toBe(0);
    expect(hit_result.state.left + MASCOT_CANVAS_CSS_SIZE).toBeLessThanOrEqual(72);

    const slide_off = create_mascot_flight(140, -72, { vx: -750, vy: 0 }, BOUNDS, platforms)!;
    const fell_off = run_until_landed(slide_off, BOUNDS, platforms);
    expect(fell_off.state.offset_y).toBe(0);
    expect(fell_off.state.left + MASCOT_CANVAS_CSS_SIZE).toBeLessThanOrEqual(72);
  });

  it("擦过桌角时向外滑落，外侧放不下画布时站上台沿", () => {
    // 同一帧穿过状态条和队列高度，滑离状态条后仍由队列接住。
    const corner_drop = create_mascot_flight(118, -84, { vx: 0, vy: 1_600 }, BOUNDS, platforms)!;
    const corner_landed = run_until_landed(
      corner_drop,
      BOUNDS,
      platforms,
      MASCOT_PHYSICS.MAX_STEP_MS,
    );
    expect(corner_landed.state.offset_y).toBe(-36);
    expect(corner_landed.state.left + MASCOT_CANVAS_CSS_SIZE).toBeLessThanOrEqual(160);

    const tight_corner_drop = create_mascot_flight(
      0,
      -100,
      { vx: 0, vy: 0 },
      BOUNDS,
      narrow_queue,
    )!;
    const tight_landed = run_until_landed(tight_corner_drop, BOUNDS, narrow_queue);
    expect(tight_landed.state.offset_y).toBe(-36);
    expect(tight_landed.state.left).toBe(4);
  });
});
