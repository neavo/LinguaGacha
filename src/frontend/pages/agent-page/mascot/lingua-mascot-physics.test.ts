import { describe, expect, it } from "vitest";
import { MASCOT_CANVAS_CSS_SIZE } from "./lingua-mascot-sprites";
import {
  create_mascot_flight,
  create_mascot_hop,
  estimate_throw_velocity,
  MASCOT_PHYSICS,
  record_velocity_sample,
  resolve_ground_y,
  resolve_landing_impact,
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
    const stopped = run_until_landed(slide);
    expect(stopped.state.hit_wall).toBe(true);
    expect(stopped.state.offset_y).toBe(0);
    expect(stopped.state.left).toBeLessThan(BOUNDS.max_left);
    expect(resolve_landing_impact(stopped.state.max_impact, stopped.state.hit_wall)).toBe("bump");
  });

  it("高速斜抛撞顶壁与侧壁始终不越界，并按综合冲击分三档结算", () => {
    const hard_throw = create_mascot_flight(350, -200, { vx: 1_500, vy: -1_200 }, BOUNDS)!;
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

  it("单向平台支持多层取最高台面、自主上下跳阶、贴地撞阶反弹、空中落台与滑出坠落", () => {
    // 队列（一级台阶 -36）与居中状态条（二级台阶 -72）叠放。
    const platforms: readonly MascotPlatform[] = [
      { left: 60, right: 380, top_y: -36 },
      { left: 140, right: 280, top_y: -72 },
    ];
    expect(resolve_ground_y(0, platforms)).toBe(0); // foot_x = 28
    expect(resolve_ground_y(60, platforms)).toBe(-36); // foot_x = 88 -> 队列
    expect(resolve_ground_y(160, platforms)).toBe(-72); // foot_x = 188 -> 状态条

    // 自主从队列（-36）向上跳上状态条（-72），即便按最大步长 32ms 推进也能精确越顶落稳。
    const up_hop = create_mascot_hop({
      from_left: 108,
      step_left: 114,
      from_y: -36,
      target_y: -72,
      bounds: BOUNDS,
      platforms,
    });
    const landed_up = run_until_landed(up_hop, BOUNDS, platforms, MASCOT_PHYSICS.MAX_STEP_MS);
    expect(landed_up.state.offset_y).toBe(-72);
    expect(resolve_ground_y(landed_up.state.left, platforms)).toBe(-72);

    // 自主走下高台（含 4px 窄边距高落差）一次干脆落到下层台面，绝不回落原地卡顿。
    const down_hop = create_mascot_hop({
      from_left: 250,
      step_left: 255,
      from_y: -72,
      target_y: -36,
      bounds: BOUNDS,
      platforms,
    });
    expect(run_until_landed(down_hop, BOUNDS, platforms).state.offset_y).toBe(-36);
    const narrow_tall_queue: readonly MascotPlatform[] = [{ left: 32, right: 380, top_y: -84 }];
    const narrow_drop = create_mascot_hop({
      from_left: 6,
      step_left: 3,
      from_y: -84,
      target_y: 0,
      bounds: BOUNDS,
      platforms: narrow_tall_queue,
    });
    expect(run_until_landed(narrow_drop, BOUNDS, narrow_tall_queue).state.offset_y).toBe(0);

    // 低地面向右猛甩撞到队列左侧立面时弹性反弹，绝不穿模进台阶内部。
    const step_hit = create_mascot_flight(0, 0, { vx: 700, vy: 0 }, BOUNDS, platforms)!;
    const hit_result = run_until_landed(step_hit, BOUNDS, platforms);
    expect(hit_result.state.hit_wall).toBe(true);
    expect(hit_result.state.offset_y).toBe(0);
    expect(hit_result.state.left + MASCOT_CANVAS_CSS_SIZE / 2).toBeLessThan(60);

    // 空中垂直放下稳稳落到状态条顶面；在状态条上向左猛甩滑出左缘后自然跌落到队列或地面。
    const drop_on_top = create_mascot_flight(180, -140, { vx: 0, vy: 0 }, BOUNDS, platforms)!;
    expect(run_until_landed(drop_on_top, BOUNDS, platforms).state.offset_y).toBe(-72);

    const slide_off = create_mascot_flight(140, -72, { vx: -750, vy: 0 }, BOUNDS, platforms)!;
    const fell_off = run_until_landed(slide_off, BOUNDS, platforms);
    expect(fell_off.state.offset_y).toBeGreaterThan(-72);
    expect(fell_off.state.offset_y).toBe(resolve_ground_y(fell_off.state.left, platforms));
  });
});
