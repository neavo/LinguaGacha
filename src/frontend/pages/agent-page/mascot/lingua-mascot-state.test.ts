import { beforeEach, describe, expect, it } from "vitest";
import {
  claim_session_mascot_tip,
  commit_session_poke,
  MASCOT_TIMING,
  parse_x_ratio,
  read_mascot_session_runtime,
  pick_session_speech,
  reset_mascot_session_for_tests,
  resolve_bubble_side,
  resolve_mascot_activity,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_mascot_stance,
  resolve_routine_mode,
  resolve_tick_interval,
  resume_mascot_routine,
  step_mascot_routine,
  step_work_action,
  step_work_speech,
  type MascotInteraction,
} from "./lingua-mascot-state";

describe("lingua-mascot-state", () => {
  let base_interaction: MascotInteraction;

  beforeEach(() => {
    reset_mascot_session_for_tests();
    base_interaction = {
      ...read_mascot_session_runtime(() => 0).interaction,
      last_active_at: 10_000,
    };
  });

  it("姿态按固定优先级裁决、工作态统一收敛且持久庆祝会被新任务或报错打断", () => {
    const now = 10_500;
    const attention = resolve_mascot_activity({
      agent_running: true,
      batch_running: true,
      attention: true,
      has_error: true,
    });
    const hot: MascotInteraction = {
      ...base_interaction,
      dizzy_until: now + 1000,
      pout_until: now + 1000,
      happy_until: now + 1000,
      error_until: now + 1000,
    };
    expect(resolve_mascot_pose(attention, hot, now, true)).toBe("dragging");
    expect(resolve_mascot_pose(attention, hot, now)).toBe("dizzy");
    expect(resolve_mascot_pose(attention, { ...hot, dizzy_until: 0 }, now)).toBe("pout");
    expect(resolve_mascot_pose(attention, { ...hot, dizzy_until: 0, pout_until: 0 }, now)).toBe(
      "happy",
    );
    expect(resolve_mascot_pose(attention, base_interaction, now)).toBe("attention");
    const later = base_interaction.last_active_at + MASCOT_TIMING.IDLE_TO_SLEEP_MS * 2;
    const celebrating = { ...base_interaction, celebration: pick_session_speech("celebrate").key };
    expect(resolve_mascot_pose("idle", celebrating, later)).toBe("celebrate");
    expect(resolve_mascot_pose("working", celebrating, later)).toBe("working");
    expect(resolve_mascot_pose("error", celebrating, later)).toBe("error");

    // 会话级连戳炸毛与超窗重置
    expect(commit_session_poke(1_000).kind).toBe("happy");
    expect(commit_session_poke(2_000).kind).toBe("happy");
    expect(commit_session_poke(3_000)).toEqual({ kind: "pout", count: 0, at: 3_000 });
    expect(commit_session_poke(4_000).count).toBe(1);
    expect(commit_session_poke(4_000 + MASCOT_TIMING.POKE_COMBO_WINDOW_MS + 1).count).toBe(1);

    // 比例容错钳制
    expect([
      parse_x_ratio(null),
      parse_x_ratio("bad"),
      parse_x_ratio("-0.5"),
      parse_x_ratio("1.8"),
      parse_x_ratio("0.42"),
    ]).toEqual([MASCOT_TIMING.DEFAULT_X_RATIO, MASCOT_TIMING.DEFAULT_X_RATIO, 0, 1, 0.42]);
  });

  it("自主节律支持贴墙避障、空闲/工作隔离走动、工作动作随机防复读轮换及困倦降频趴睡", () => {
    const base = base_interaction.last_active_at;
    const start_at = base + MASCOT_TIMING.IDLE_ROUTINE_START_MS;
    expect(resolve_routine_mode("idle", base, base + 1_000)).toBeNull();
    expect(resolve_routine_mode("idle", base, start_at)).toBe("idle");
    expect(resolve_routine_mode("working", base, base)).toBe("working");
    expect(resolve_routine_mode("attention", base, start_at)).toBeNull();

    const idle = {
      mode: "idle",
      routine: null,
      x_ratio: 0,
      max_left: 400,
      dt_ms: MASCOT_TIMING.TICK_MS,
      now: start_at,
    } as const;
    const from_left = step_mascot_routine(idle, () => 0.2);
    const { routine } = from_left;
    if (routine.kind !== "stroll") throw new Error("预期从左侧起步");
    expect(resolve_mascot_stance("idle", routine, 0)).toEqual({
      kind: "walk",
      direction: 1,
      walked_px: 0,
    });
    expect(resolve_mascot_stance("working", routine, 0).kind).toBe("stand");
    expect(resolve_mascot_stance("working", null, 0, 0)).toEqual({ kind: "jump", direction: 0 });
    expect(resolve_mascot_stance("sleep", null, 0, 1).kind).toBe("stand");

    let current = from_left;
    for (let i = 1; i <= 80 && current.routine.kind === "stroll"; i++) {
      current = step_mascot_routine({ ...idle, ...current, now: start_at + i * idle.dt_ms });
    }
    expect(current.routine.kind).toBe("rest");
    expect(current.x_ratio).toBeCloseTo(routine.target_x_ratio);

    // 工作先停顿再走动，不能沿用空闲时的目标。
    const working = { ...idle, mode: "working", routine } as const;
    const rest = step_mascot_routine(working).routine;
    if (rest.kind !== "rest") throw new Error("预期工作开始时先停顿");
    const walk = step_mascot_routine({ ...working, routine: rest, now: rest.until }, () => 0.2);
    expect(resolve_mascot_stance("working", walk.routine, walk.x_ratio).kind).toBe("walk");

    const a1 = step_work_action(true, null, base, () => 0)!;
    expect(step_work_action(true, a1, a1.until - 1, () => 0)).toBe(a1);
    const a2 = step_work_action(true, a1, a1.until, () => 0)!;
    expect(a2.kind).not.toBe(a1.kind);
    expect(step_work_action(false, a2, a2.until - 1, () => 0)).toBeNull();

    const sit = step_mascot_routine({ ...idle, x_ratio: 0.5, max_left: 20 }, () => 0);
    expect(resolve_mascot_stance("idle", sit.routine, sit.x_ratio).kind).toBe("sit");
    expect(
      resolve_mascot_pose("idle", base_interaction, base + MASCOT_TIMING.IDLE_TO_YAWN_MS),
    ).toBe("yawn");
    expect(
      resolve_mascot_pose("idle", base_interaction, base + MASCOT_TIMING.IDLE_TO_SLEEP_MS),
    ).toBe("sleep");
    expect(resolve_tick_interval("sleep")).toBeGreaterThan(resolve_tick_interval("yawn"));
  });

  it.each([-1, 1] as const)("方向 %i 只累计地面步程，跨阶后续走或收步休息", (direction) => {
    const target_x_ratio = 0.5 + direction * 0.2;
    const { routine, x_ratio } = step_mascot_routine({
      mode: "working",
      routine: { mode: "working", kind: "stroll", speed_px_s: 32, walked_px: 0, target_x_ratio },
      x_ratio: 0.5,
      max_left: 400,
      dt_ms: 100,
      now: 1000,
    });
    const distance = (x_ratio - 0.5) * direction * 400;
    expect(distance).toBeGreaterThan(0);
    expect(resolve_mascot_stance("working", routine, x_ratio, direction)).toEqual({
      kind: "jump",
      direction,
    });
    const landed = 0.5 + direction * 0.1;
    const resumed = resume_mascot_routine(routine, landed, direction, 1200);
    expect(resolve_mascot_stance("working", resumed, landed)).toEqual({
      kind: "walk",
      direction,
      walked_px: expect.closeTo(distance),
    });
    expect(resume_mascot_routine(routine, target_x_ratio, direction, 1200)?.kind).toBe("rest");
    expect(
      resume_mascot_routine(routine, target_x_ratio + direction * 0.01, direction, 1200)?.kind,
    ).toBe("rest");
  });

  it("台词防复读、Tip 去重、气泡四级裁决与按任务类型分池的工作反馈排期符合契约", () => {
    const s_dizzy = pick_session_speech("dizzy", () => 0);
    expect(pick_session_speech("dizzy", () => 0).key).not.toBe(s_dizzy.key);

    const both = { search_model: true, media_model: true };
    expect(claim_session_mascot_tip({ search_model: false, media_model: false })).toBeNull();
    const tip = claim_session_mascot_tip(both, () => 0)!;
    expect(claim_session_mascot_tip(both, () => 0)!.id).not.toBe(tip.id);
    expect(claim_session_mascot_tip(both)).toBeNull();

    const now = 20_000;
    const k1 = s_dizzy.key;
    const celebration = pick_session_speech("celebrate").key;
    const options = { show_star: true, active_tip: tip, now };
    expect(
      resolve_mascot_bubble({
        ...options,
        pose: "dragging",
        interaction: { ...base_interaction, celebration },
      }),
    ).toBeNull();
    expect(
      resolve_mascot_bubble({
        ...options,
        pose: "celebrate",
        interaction: { ...base_interaction, celebration },
      }),
    ).toEqual({ kind: "star", speech_key: celebration });
    expect(
      resolve_mascot_bubble({
        ...options,
        pose: "pout",
        interaction: { ...base_interaction, speech: { kind: "bump", key: k1 } },
      }),
    ).toEqual({ kind: "speech", speech_key: k1 });
    const working = {
      ...options,
      pose: "working",
      show_star: false,
      interaction: {
        ...base_interaction,
        work_speech_until: now + 1,
        speech: { kind: "batch_working", key: k1 },
      },
    } as const;
    expect(resolve_mascot_bubble(working)).toEqual({ kind: "tip", tip });
    expect(resolve_mascot_bubble({ ...working, active_tip: null })).toEqual({
      kind: "speech",
      speech_key: k1,
    });

    // 长任务工作反馈：排期 -> 阻塞顺延 -> 按 batch_running 区分词库 -> 离开清零
    const s1 = step_work_speech(
      {
        pose: "working",
        batch_running: false,
        work_speech_at: 0,
        work_speech_until: 0,
        blocked: false,
        now,
      },
      () => 0,
    );
    const s2 = step_work_speech(
      {
        pose: "working",
        batch_running: false,
        work_speech_at: s1.work_speech_at,
        work_speech_until: 0,
        blocked: true,
        now: s1.work_speech_at,
      },
      () => 0,
    );
    const s3 = step_work_speech(
      {
        pose: "working",
        batch_running: true,
        work_speech_at: s2.work_speech_at,
        work_speech_until: 0,
        blocked: false,
        now: s2.work_speech_at,
      },
      () => 0,
    );
    expect(s2.work_speech_at).toBeGreaterThan(s1.work_speech_at);
    expect(s3.trigger_kind).toBe("batch_working");
    expect(
      step_work_speech({
        pose: "idle",
        batch_running: false,
        work_speech_at: s3.work_speech_at,
        work_speech_until: s3.work_speech_until,
        blocked: false,
        now: s2.work_speech_at + 500,
      }),
    ).toEqual({ work_speech_at: 0, work_speech_until: 0, trigger_kind: null });
    expect([resolve_bubble_side(100, 400), resolve_bubble_side(300, 400)]).toEqual([
      "right",
      "left",
    ]);
  });
});
