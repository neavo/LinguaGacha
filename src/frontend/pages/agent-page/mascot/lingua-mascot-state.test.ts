import { describe, expect, it } from "vitest";
import {
  claim_session_mascot_tip,
  MASCOT_TIMING,
  parse_x_ratio,
  pick_mascot_speech_key,
  pick_mascot_tip,
  reset_session_mascot_tips_for_tests,
  resolve_bubble_side,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_poke_reaction,
  resolve_tick_interval,
  step_idle_routine,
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
  idle_routine: null,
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

  it("空闲期间按随机轻日常在横轨内自由散步或坐边晃脚，到达新位置后直接停稳，最终进入伸懒腰与降频趴睡", () => {
    const base = BASE_INTERACTION.last_active_at;
    const routine_now = base + MASCOT_TIMING.IDLE_ROUTINE_START_MS;
    const start_idle = (x_ratio: number, max_left: number, random: () => number) =>
      step_idle_routine(
        { routine: null, x_ratio, max_left, dt_ms: MASCOT_TIMING.TICK_MS, now: routine_now },
        random,
      );

    // 贴墙位自动朝开阔侧选点，中间位支持左右双向散步。
    const from_left = start_idle(0, 400, () => 0.2);
    const from_right = start_idle(1, 400, () => 0.2);
    const middle_left = start_idle(0.5, 500, () => 0);
    let random_call = 0;
    const middle_right = start_idle(0.5, 500, () => (random_call++ === 0 ? 0 : 0.99));
    expect(from_left.routine.kind === "stroll" && from_left.routine.target_x_ratio > 0).toBe(true);
    expect(from_right.routine.kind === "stroll" && from_right.routine.target_x_ratio < 1).toBe(
      true,
    );
    expect(middle_left.routine.kind === "stroll" && middle_left.routine.target_x_ratio < 0.5).toBe(
      true,
    );
    expect(
      middle_right.routine.kind === "stroll" && middle_right.routine.target_x_ratio > 0.5,
    ).toBe(true);

    // 散步持续推进直至抵达目标位置，完成后进入停顿且留在新位置不回原位。
    expect(
      resolve_mascot_pose(
        BASE_SIGNALS,
        { ...BASE_INTERACTION, idle_routine: from_left.routine },
        routine_now,
      ),
    ).toBe("stroll");

    const target_x = from_left.routine.kind === "stroll" ? from_left.routine.target_x_ratio : 0;
    let stepped = from_left;
    let now = routine_now;
    for (let i = 0; i < 120 && stepped.routine.kind === "stroll"; i++) {
      now += MASCOT_TIMING.TICK_MS;
      stepped = step_idle_routine(
        {
          routine: stepped.routine,
          x_ratio: stepped.x_ratio,
          max_left: 400,
          dt_ms: MASCOT_TIMING.TICK_MS,
          now,
        },
        () => 0.5,
      );
    }
    expect(stepped.routine.kind).toBe("rest");
    expect(stepped.x_ratio).toBeCloseTo(target_x, 6);

    // 横轨过窄无法成步时退化为坐边晃脚，超过困倦阈值后转入伸懒腰与降频趴睡。
    const sit_step = start_idle(0.5, 20, () => 0);
    expect(sit_step.routine.kind).toBe("sit");
    expect(
      resolve_mascot_pose(
        BASE_SIGNALS,
        { ...BASE_INTERACTION, idle_routine: sit_step.routine },
        routine_now,
      ),
    ).toBe("sit");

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

  it("外部存储比例容错钳制符合边界约束", () => {
    expect(parse_x_ratio(null)).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("")).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("bad")).toBe(MASCOT_TIMING.DEFAULT_X_RATIO);
    expect(parse_x_ratio("-0.5")).toBe(0);
    expect(parse_x_ratio("1.8")).toBe(1);
    expect(parse_x_ratio("0.42")).toBe(0.42);
  });

  it("台词选句防复读、小 Tip 按条件随机抽选与去重，气泡按姿态台词 > 导出点星 > 小 Tip 裁决", () => {
    const first_speech = pick_mascot_speech_key("dizzy", null, () => 0);
    expect(pick_mascot_speech_key("dizzy", first_speech, () => 0)).not.toBe(first_speech);
    expect(pick_mascot_speech_key("dizzy", first_speech, () => 0.99)).not.toBe(first_speech);

    const search_only = { search_model: true, media_model: false };
    const both_unconfigured = { search_model: true, media_model: true };
    const none_unconfigured = { search_model: false, media_model: false };

    const tip_a = pick_mascot_tip(search_only, new Set(), () => 0)!;
    const tip_b = pick_mascot_tip(search_only, new Set(), () => 0.99)!;
    expect(tip_a.id).toBe("search_model");
    expect(tip_b.key).not.toBe(tip_a.key);
    expect(pick_mascot_tip(both_unconfigured, new Set(), () => 0)?.id).toBe("search_model");
    expect(pick_mascot_tip(both_unconfigured, new Set(), () => 0.99)?.id).toBe("media_model");
    expect(pick_mascot_tip(none_unconfigured, new Set())).toBeNull();
    expect(pick_mascot_tip(search_only, new Set(["search_model"]))).toBeNull();

    reset_session_mascot_tips_for_tests();
    expect(claim_session_mascot_tip(both_unconfigured, () => 0)?.id).toBe("search_model");
    expect(claim_session_mascot_tip(both_unconfigured, () => 0)?.id).toBe("media_model");
    expect(claim_session_mascot_tip(both_unconfigured)).toBeNull();
    reset_session_mascot_tips_for_tests();

    const now = 20_000;
    const idle_state = { celebrating: false, happy_until: 0 };
    const celebrate_speech = { kind: "celebrate" as const, key: first_speech };
    const pout_speech = { kind: "pout" as const, key: first_speech };
    const bump_key = pick_mascot_speech_key("bump", null, () => 0);
    const bump_speech = { kind: "bump" as const, key: bump_key };
    expect(pick_mascot_speech_key("bump", bump_key, () => 0)).not.toBe(bump_key);

    expect(
      resolve_mascot_bubble({
        pose: "dragging",
        interaction: { celebrating: true, happy_until: 0 },
        speech: celebrate_speech,
        show_star: true,
        active_tip: tip_a,
        now,
      }),
    ).toBeNull();
    expect(
      resolve_mascot_bubble({
        pose: "happy",
        interaction: { celebrating: true, happy_until: 0 },
        speech: celebrate_speech,
        show_star: true,
        active_tip: tip_a,
        now,
      }),
    ).toEqual({ kind: "star", speech_key: first_speech });
    expect(
      resolve_mascot_bubble({
        pose: "pout",
        interaction: idle_state,
        speech: pout_speech,
        show_star: true,
        active_tip: tip_a,
        now,
      }),
    ).toEqual({ kind: "speech", speech_key: first_speech });
    expect(
      resolve_mascot_bubble({
        pose: "pout",
        interaction: idle_state,
        speech: bump_speech,
        show_star: true,
        active_tip: tip_a,
        now,
      }),
    ).toEqual({ kind: "speech", speech_key: bump_key });
    expect(
      resolve_mascot_bubble({
        pose: "idle",
        interaction: idle_state,
        speech: pout_speech,
        show_star: true,
        active_tip: tip_a,
        now,
      }),
    ).toEqual({ kind: "star", speech_key: null });
    expect(
      resolve_mascot_bubble({
        pose: "working",
        interaction: idle_state,
        speech: null,
        show_star: false,
        active_tip: tip_a,
        now,
      }),
    ).toEqual({ kind: "tip", tip: tip_a });
    expect(
      resolve_mascot_bubble({
        pose: "idle",
        interaction: idle_state,
        speech: celebrate_speech,
        show_star: false,
        active_tip: null,
        now,
      }),
    ).toBeNull();

    expect(resolve_bubble_side(100, 400)).toBe("right");
    expect(resolve_bubble_side(300, 400)).toBe("left");
  });
});
