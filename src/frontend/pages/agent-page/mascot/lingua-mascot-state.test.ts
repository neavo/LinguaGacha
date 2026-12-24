import { beforeEach, describe, expect, it } from "vitest";
import {
  catch_up_mascot_routine,
  claim_session_mascot_tip,
  commit_session_poke,
  MASCOT_ACTION_PERIODS,
  MASCOT_ROUTINE,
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
  resolve_tick_interval,
  resume_mascot_routine,
  step_auto_speech,
  step_mascot_routine,
  type MascotActionState,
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
    expect(resolve_mascot_pose(attention, hot, now, { dragging: true })).toBe("dragging");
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

  const start = 10_000;
  const stand = { kind: "stand", until: start, next: null } as const;
  const ground = {
    pose: "idle",
    grounded: true,
    x_ratio: 0.5,
    max_left: 400,
    valid_ranges: [{ min: 0, max: 400 }],
    dt_ms: MASCOT_TIMING.TICK_MS,
    now: start,
  } as const;
  const book: MascotActionState = {
    kind: "book",
    phase_ticks: MASCOT_ACTION_PERIODS.book - 2,
    target_ticks: MASCOT_ACTION_PERIODS.book * 2,
    last_action: "book",
  };

  it("动作收手与坐↔走切换均统一经由 20 拍空手过渡，过渡期保持空手不新开动作", () => {
    const settle_ms = MASCOT_ROUTINE.TRANSITION_TICKS * MASCOT_TIMING.TICK_MS;
    const settled_idle: MascotActionState = {
      ...base_interaction.action,
      phase_ticks: MASCOT_ROUTINE.TRANSITION_TICKS - 1,
    };

    // 1. 站立到期若还在看书，收手瞬间先空手静置 20 拍再迈步，避免同一拍突兀起步。
    const wait_walk = step_mascot_routine({ ...ground, routine: stand, action: book }, () => 0);
    expect(wait_walk.routine).toEqual({ kind: "stand", until: start, next: "walk" });
    const finishing = { ...book, phase_ticks: book.target_ticks - 1 };
    const just_closed = step_mascot_routine(
      { ...ground, routine: wait_walk.routine, action: finishing, now: start + ground.dt_ms },
      () => 0.9,
    );
    expect(just_closed.action.kind).toBe("idle");
    expect(just_closed.action.phase_ticks).toBe(0);
    expect(just_closed.routine).toEqual(wait_walk.routine);
    const walk = step_mascot_routine(
      {
        ...ground,
        routine: just_closed.routine,
        action: settled_idle,
        now: start + settle_ms,
        valid_ranges: [{ min: 0, max: 210 }], // 右侧空间不足，抽样只能向左走。
      },
      () => 0.9,
    );
    if (walk.routine?.kind !== "walk") throw new Error("空手静置满 20 拍后应沿用先前抽中的散步");
    expect(walk.action.kind).toBe("idle");
    expect(walk.routine.target_x_ratio).toBeLessThan(ground.x_ratio);

    // 2. 走动中途空手周期演满也不新开动作；抵达后可进入固定 20 拍短站过渡再坐下。
    const idle_end = { ...walk.action, phase_ticks: walk.action.target_ticks - 1 };
    const still_idle = step_mascot_routine({ ...ground, routine: walk.routine, action: idle_end });
    expect(still_idle.action.kind).toBe("idle");
    const target = walk.routine.target_x_ratio;
    const arrived = step_mascot_routine(
      {
        ...ground,
        routine: walk.routine,
        action: walk.action,
        x_ratio: target - 1 / ground.max_left,
      },
      () => 0,
    );
    expect(arrived.x_ratio).toBe(target);
    expect(arrived.routine).toEqual({
      kind: "stand",
      until: start + settle_ms,
      next: "sit",
    });

    // 3. 短站过渡期间空手不新开动作，满 20 拍直接进入坐姿。
    const holding = step_mascot_routine(
      { ...ground, routine: arrived.routine, action: idle_end, now: start + 1_000 },
      () => 0,
    );
    expect(holding.action.kind).toBe("idle");
    expect(holding.routine?.kind).toBe("stand");
    const sat = step_mascot_routine(
      { ...ground, routine: holding.routine, action: holding.action, now: start + settle_ms },
      () => 0,
    );
    if (sat.routine?.kind !== "sit") throw new Error("短站过渡结束后应进入坐姿");
    expect(
      resolve_mascot_stance("error", sat.routine, ground.x_ratio, start + settle_ms).kind,
    ).toBe("sit");

    // 4. 坐着到期收手后同样先空手缓 20 拍再起身，并可经 20 拍短站过渡去散步。
    const due = { ...ground, routine: sat.routine, now: sat.routine.until };
    expect(step_mascot_routine({ ...due, action: finishing }, () => 0).routine?.kind).toBe("sit");
    const transition_walk = step_mascot_routine({ ...due, action: settled_idle }, () => 0);
    expect(transition_walk.routine).toEqual({
      kind: "stand",
      until: sat.routine.until + settle_ms,
      next: "walk",
    });
    const narrow = {
      ...ground,
      routine: stand,
      action: settled_idle,
      max_left: 20,
      valid_ranges: [{ min: 0, max: 20 }],
    };
    expect(step_mascot_routine(narrow, () => 0).routine?.kind).toBe("sit");
  });

  it("日常动作含单遍打哈欠、整周期收尾回空手且不连续复读，跨阶暂停地面步拍", () => {
    const resting = {
      ...ground,
      pose: "working",
      routine: { ...stand, until: start + 10_000 },
    } as const;
    // 空手结束抽取日常动作，random 接近 1 时抽中末尾的 yawn，只演 1 遍。
    const idle_end = {
      ...base_interaction.action,
      phase_ticks: base_interaction.action.target_ticks - 1,
    };
    const yawn = step_mascot_routine({ ...resting, action: idle_end }, () => 0.99).action;
    expect(yawn.kind).toBe("yawn");
    expect(yawn.target_ticks).toBe(MASCOT_ACTION_PERIODS.yawn);
    const back_idle = step_mascot_routine(
      { ...resting, action: { ...yawn, phase_ticks: yawn.target_ticks - 1 } },
      () => 0,
    ).action;
    expect(back_idle.kind).toBe("idle");
    const next_action = step_mascot_routine(
      { ...resting, action: { ...back_idle, phase_ticks: back_idle.target_ticks - 1 } },
      () => 0.99,
    ).action;
    expect(["idle", "yawn"]).not.toContain(next_action.kind);

    // 跨阶跳跃期间暂停地面步拍。
    const routine = { kind: "walk", speed_px_s: 30, walked_ticks: 3, target_x_ratio: 0.8 } as const;
    const hop = step_mascot_routine({
      ...ground,
      grounded: false,
      routine,
      action: base_interaction.action,
    });
    expect(hop.routine).toEqual(routine);
  });

  it("空闲后先打哈欠再趴睡，睡着后放下动作并降频", () => {
    const base = base_interaction.last_active_at;
    const sleep = step_mascot_routine({ ...ground, pose: "sleep", routine: stand, action: book });
    expect(sleep.action.kind).toBe("idle");
    expect(sleep.routine).toBeNull();
    expect(
      resolve_mascot_pose("idle", base_interaction, base + MASCOT_TIMING.IDLE_TO_YAWN_MS),
    ).toBe("yawn");
    expect(
      resolve_mascot_pose("idle", base_interaction, base + MASCOT_TIMING.IDLE_TO_SLEEP_MS),
    ).toBe("sleep");
    expect(resolve_tick_interval("sleep")).toBeGreaterThan(resolve_tick_interval("yawn"));
  });

  it.each([-1, 1] as const)("方向 %i 只累计地面步拍，跨阶后续走或收步站立", (direction) => {
    const target_x_ratio = 0.5 + direction * 0.2;
    const { routine, x_ratio } = step_mascot_routine({
      ...ground,
      routine: { kind: "walk", speed_px_s: 30, walked_ticks: 0, target_x_ratio },
      action: base_interaction.action,
    });
    expect((x_ratio - ground.x_ratio) * direction).toBeGreaterThan(0);
    expect(resolve_mascot_stance("working", routine, x_ratio, 1000, direction)).toEqual({
      kind: "jump",
      direction,
    });
    const landed = 0.5 + direction * 0.1;
    const resumed = resume_mascot_routine(routine, landed, direction, 1200);
    expect(resolve_mascot_stance("working", resumed, landed, 1200)).toEqual({
      kind: "walk",
      direction,
      walked_ticks: 1,
    });
    expect(resume_mascot_routine(routine, target_x_ratio, direction, 1200)?.kind).toBe("stand");
    expect(
      resume_mascot_routine(routine, target_x_ratio + direction * 0.01, direction, 1200)?.kind,
    ).toBe("stand");
  });

  it("同场景避免连续复读，提示在会话内只出现一次", () => {
    const first = pick_session_speech("dizzy", () => 0);
    expect(pick_session_speech("dizzy", () => 0).key).not.toBe(first.key);

    const both = { search_model: true, media_model: true };
    expect(claim_session_mascot_tip({ search_model: false, media_model: false })).toBeNull();
    const tip = claim_session_mascot_tip(both, () => 0)!;
    expect(claim_session_mascot_tip(both, () => 0)!.id).not.toBe(tip.id);
    expect(claim_session_mascot_tip(both)).toBeNull();
  });

  it("拖拽隐藏气泡，庆祝和交互台词优先于提示", () => {
    const tip = claim_session_mascot_tip({ search_model: true, media_model: false });
    const now = 20_000;
    const bump = pick_session_speech("bump");
    const speech_key = pick_session_speech("celebrate").key;
    const options = {
      interaction: { ...base_interaction, celebration: speech_key },
      show_star: true,
      active_tip: tip,
      now,
    };
    expect(resolve_mascot_bubble({ ...options, pose: "dragging" })).toBeNull();
    expect(resolve_mascot_bubble({ ...options, pose: "celebrate" })).toEqual({
      kind: "star",
      speech_key,
    });
    expect(resolve_mascot_bubble({ ...options, pose: "celebrate", show_star: false })).toEqual({
      kind: "speech",
      speech_key,
    });
    expect(
      resolve_mascot_bubble({
        ...options,
        pose: "pout",
        interaction: { ...base_interaction, speech: bump },
      }),
    ).toEqual({ kind: "speech", speech_key: bump.key });
  });

  it("提示占位时推迟开口，提示消失后只在当前姿态的展示期内说话", () => {
    const tip = claim_session_mascot_tip({ search_model: true, media_model: false })!;
    const first = step_auto_speech(null, "working", 0, false)!;
    const retry = step_auto_speech(first, "working", first.next_at, true)!;
    expect(retry.bubble).toBeNull();
    expect(retry.next_at).toBeGreaterThan(first.next_at);

    expect(step_auto_speech(retry, "working", retry.next_at - 1, false)?.bubble).toBeNull();
    const now = retry.next_at;
    const auto_speech = step_auto_speech(retry, "working", now, false)!;
    const options = {
      pose: "working",
      interaction: { ...base_interaction, auto_speech },
      active_tip: null,
      show_star: false,
      now,
    } as const;
    expect(resolve_mascot_bubble({ ...options, active_tip: tip })).toEqual({ kind: "tip", tip });
    expect(resolve_mascot_bubble(options)?.kind).toBe("speech");
    expect(resolve_mascot_bubble({ ...options, pose: "idle" })).toBeNull();
    expect(resolve_mascot_bubble({ ...options, now: auto_speech.bubble!.until })).toBeNull();
  });

  it("切到空闲时丢弃已到期的工作排期，重新等待首句，入睡后停止", () => {
    const work = step_auto_speech(null, "working", 0, false)!;
    const idle = step_auto_speech(work, "idle", work.next_at, false)!;
    expect(idle.bubble).toBeNull();
    expect(idle.next_at).toBeGreaterThan(work.next_at);
    const talking = step_auto_speech(idle, "idle", idle.next_at, false)!;
    expect(talking.bubble).not.toBeNull();
    expect(talking.next_at).toBeGreaterThan(talking.bubble!.until);
    expect(step_auto_speech(talking, "sleep", talking.next_at, false)).toBeNull();
  });

  it("气泡向横轨空间较大的一侧展开", () => {
    expect([resolve_bubble_side(100, 400), resolve_bubble_side(300, 400)]).toEqual([
      "right",
      "left",
    ]);
  });

  it("离屏按步速续走，入睡或庆祝后停止补算，长任务限制补算时长", () => {
    const walking = {
      ...read_mascot_session_runtime(() => ground.x_ratio),
      activity: "working",
      last_stepped_at: start,
      x_ratio: ground.x_ratio,
      interaction: {
        ...base_interaction,
        routine: { kind: "walk", target_x_ratio: 0.9, speed_px_s: 30, walked_ticks: 0 },
      },
    } as const;
    const resumed = catch_up_mascot_routine(walking, start + 2_000, ground);
    expect((resumed.x_ratio - walking.x_ratio) * ground.max_left).toBeCloseTo(60);

    const elapsed = MASCOT_ROUTINE.OFFLINE_CATCHUP_MAX_MS * 2;
    const slept = catch_up_mascot_routine(
      { ...walking, activity: "idle" },
      start + elapsed,
      ground,
    );
    const celebrating = catch_up_mascot_routine(
      {
        ...walking,
        activity: "idle",
        interaction: { ...walking.interaction, celebration: pick_session_speech("celebrate").key },
      },
      start + elapsed,
      ground,
    );
    const working = catch_up_mascot_routine(walking, start + elapsed, ground);
    expect(slept.interaction.routine).toBeNull();
    expect(slept.tick).toBeLessThan(working.tick);
    expect(celebrating.x_ratio).toBe(walking.x_ratio);
    expect(celebrating.tick).toBe(walking.tick + 1);
    expect(working.tick).toBe(MASCOT_ROUTINE.OFFLINE_CATCHUP_MAX_MS / ground.dt_ms);
  });
});
