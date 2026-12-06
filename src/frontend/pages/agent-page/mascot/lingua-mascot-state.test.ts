import { describe, expect, it } from "vitest";
import {
  MASCOT_TIMING,
  parse_x_ratio,
  resolve_fall_duration_ms,
  resolve_mascot_pose,
  resolve_poke_reaction,
  resolve_stroll_offset_px,
  resolve_tick_interval,
  type MascotInteraction,
  type MascotSignals,
} from "./lingua-mascot-state";

const BASE_SIGNALS: MascotSignals = {
  agent_running: false,
  batch_running: false,
  attention: false,
  has_error: false,
};

const BASE_INTERACTION: MascotInteraction = {
  dragging: false,
  celebrating: false,
  happy_until: 0,
  pout_until: 0,
  dizzy_until: 0,
  error_until: 0,
  land_until: 0,
  last_active_at: 10_000,
};

describe("lingua-mascot-state", () => {
  it("按固定优先级解析运行态与交互态，且持久成功态会被新任务或出错打断", () => {
    const now = 10_500;
    const all_signals: MascotSignals = {
      agent_running: true,
      batch_running: true,
      attention: true,
      has_error: true,
    };
    const active_interaction: MascotInteraction = {
      ...BASE_INTERACTION,
      dragging: true,
      celebrating: true,
      dizzy_until: now + 1000,
      pout_until: now + 1000,
      happy_until: now + 1000,
      error_until: now + 1000,
    };

    expect(resolve_mascot_pose(all_signals, active_interaction, now)).toBe("dragging");
    expect(resolve_mascot_pose(all_signals, { ...active_interaction, dragging: false }, now)).toBe(
      "dizzy",
    );
    expect(
      resolve_mascot_pose(
        all_signals,
        { ...active_interaction, dragging: false, dizzy_until: 0 },
        now,
      ),
    ).toBe("pout");
    expect(
      resolve_mascot_pose(
        all_signals,
        { ...active_interaction, dragging: false, dizzy_until: 0, pout_until: 0 },
        now,
      ),
    ).toBe("happy");
    expect(resolve_mascot_pose(all_signals, BASE_INTERACTION, now)).toBe("attention");
    expect(resolve_mascot_pose({ ...all_signals, attention: false }, BASE_INTERACTION, now)).toBe(
      "batch_working",
    );
    expect(
      resolve_mascot_pose({ ...BASE_SIGNALS, agent_running: true }, BASE_INTERACTION, now),
    ).toBe("working");
    expect(resolve_mascot_pose({ ...BASE_SIGNALS, has_error: true }, BASE_INTERACTION, now)).toBe(
      "error",
    );
    expect(resolve_mascot_pose(BASE_SIGNALS, BASE_INTERACTION, now)).toBe("idle");

    const celebrating: MascotInteraction = { ...BASE_INTERACTION, celebrating: true };
    const long_after = BASE_INTERACTION.last_active_at + MASCOT_TIMING.IDLE_TO_SLEEP_MS * 2;
    expect(resolve_mascot_pose(BASE_SIGNALS, celebrating, long_after)).toBe("happy");
    expect(
      resolve_mascot_pose({ ...BASE_SIGNALS, agent_running: true }, celebrating, long_after),
    ).toBe("working");
    expect(resolve_mascot_pose({ ...BASE_SIGNALS, has_error: true }, celebrating, long_after)).toBe(
      "error",
    );
  });

  it("空闲期间依次进入坐边晃脚、有界往返散步、伸懒腰与降频趴睡", () => {
    const base = BASE_INTERACTION.last_active_at;
    const sit_idle_ms = MASCOT_TIMING.IDLE_ROUTINE_START_MS + MASCOT_TIMING.IDLE_ROUTINE_WARMUP_MS;
    expect(resolve_mascot_pose(BASE_SIGNALS, BASE_INTERACTION, base + sit_idle_ms)).toBe("sit");
    expect(resolve_stroll_offset_px(sit_idle_ms)).toBe(0);

    const stroll_idle_ms = sit_idle_ms + MASCOT_TIMING.IDLE_ROUTINE_CYCLE_MS + 2_000;
    expect(resolve_mascot_pose(BASE_SIGNALS, BASE_INTERACTION, base + stroll_idle_ms)).toBe(
      "stroll",
    );
    const offset = resolve_stroll_offset_px(stroll_idle_ms);
    expect(Math.abs(offset)).toBeGreaterThan(0);
    expect(Math.abs(offset)).toBeLessThanOrEqual(MASCOT_TIMING.STROLL_MAX_OFFSET_PX);

    expect(
      resolve_mascot_pose(BASE_SIGNALS, BASE_INTERACTION, base + MASCOT_TIMING.IDLE_TO_YAWN_MS),
    ).toBe("yawn");
    expect(
      resolve_mascot_pose(BASE_SIGNALS, BASE_INTERACTION, base + MASCOT_TIMING.IDLE_TO_SLEEP_MS),
    ).toBe("sleep");
    expect(resolve_tick_interval("sleep")).toBeGreaterThan(resolve_tick_interval("yawn"));
  });

  it("短时间内连戳达到阈值后触发傲娇炸毛并清零连击，超时重新计数", () => {
    const first = resolve_poke_reaction(0, 0, 1_000);
    const second = resolve_poke_reaction(first.count, first.at, 2_000);
    const third = resolve_poke_reaction(second.count, second.at, 3_000);
    expect(first.kind).toBe("happy");
    expect(second.kind).toBe("happy");
    expect(third).toEqual({ kind: "pout", count: 0, at: 3_000 });

    const expired = resolve_poke_reaction(2, 1_000, 1_000 + MASCOT_TIMING.POKE_COMBO_WINDOW_MS + 1);
    expect(expired).toEqual({
      kind: "happy",
      count: 1,
      at: 1_000 + MASCOT_TIMING.POKE_COMBO_WINDOW_MS + 1,
    });
  });

  it("外部存储比例容错钳制与自由落体时长封顶符合边界约束", () => {
    expect(parse_x_ratio(null)).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("")).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("bad")).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("-0.5")).toBe(0);
    expect(parse_x_ratio("1.8")).toBe(1);
    expect(parse_x_ratio("0.42")).toBe(0.42);

    expect(resolve_fall_duration_ms(0)).toBe(0);
    expect(resolve_fall_duration_ms(100)).toBeGreaterThanOrEqual(MASCOT_TIMING.FALL_MIN_MS);
    expect(resolve_fall_duration_ms(10_000)).toBe(MASCOT_TIMING.FALL_MAX_MS);
  });
});
