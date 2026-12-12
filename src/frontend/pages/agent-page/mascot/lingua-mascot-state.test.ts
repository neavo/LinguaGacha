import { beforeEach, describe, expect, it } from "vitest";
import {
  claim_session_mascot_tip,
  commit_session_poke,
  MASCOT_TIMING,
  parse_x_ratio,
  pick_session_speech,
  reset_mascot_session_for_tests,
  resolve_bubble_side,
  resolve_mascot_bubble,
  resolve_mascot_pose,
  resolve_mascot_stance,
  resolve_routine_mode,
  resolve_tick_interval,
  step_mascot_routine,
  step_work_action,
  step_work_speech,
  type MascotInteraction,
  type MascotSignals,
} from "./lingua-mascot-state";

const IDLE_SIG: MascotSignals = {
  dragging: false,
  agent_running: false,
  batch_running: false,
  attention: false,
  has_error: false,
};
const BASE_INT: MascotInteraction = {
  celebrating: false,
  happy_until: 0,
  pout_until: 0,
  dizzy_until: 0,
  error_until: 0,
  land_until: 0,
  last_active_at: 10_000,
  routine: null,
  work_action: null,
  work_speech_at: 0,
  work_speech_until: 0,
  speech: null,
};

describe("lingua-mascot-state", () => {
  beforeEach(() => {
    reset_mascot_session_for_tests();
  });

  it("姿态按固定优先级裁决、工作态统一收敛且持久庆祝会被新任务或报错打断", () => {
    const now = 10_500;
    const all_sig: MascotSignals = {
      dragging: true,
      agent_running: true,
      batch_running: true,
      attention: true,
      has_error: true,
    };
    const grounded_all: MascotSignals = { ...all_sig, dragging: false };
    const hot: MascotInteraction = {
      ...BASE_INT,
      celebrating: true,
      dizzy_until: now + 1000,
      pout_until: now + 1000,
      happy_until: now + 1000,
      error_until: now + 1000,
    };
    expect(resolve_mascot_pose(all_sig, hot, now)).toBe("dragging");
    expect(resolve_mascot_pose(grounded_all, hot, now)).toBe("dizzy");
    expect(resolve_mascot_pose(grounded_all, { ...hot, dizzy_until: 0 }, now)).toBe("pout");
    expect(resolve_mascot_pose(grounded_all, { ...hot, dizzy_until: 0, pout_until: 0 }, now)).toBe(
      "happy",
    );
    expect(resolve_mascot_pose(grounded_all, BASE_INT, now)).toBe("attention");
    expect(resolve_mascot_pose({ ...IDLE_SIG, batch_running: true }, BASE_INT, now)).toBe(
      "working",
    );
    expect(resolve_mascot_pose({ ...IDLE_SIG, agent_running: true }, BASE_INT, now)).toBe(
      "working",
    );
    expect(resolve_mascot_pose({ ...IDLE_SIG, has_error: true }, BASE_INT, now)).toBe("error");

    const later = BASE_INT.last_active_at + MASCOT_TIMING.IDLE_TO_SLEEP_MS * 2;
    const celebrating = { ...BASE_INT, celebrating: true };
    expect(resolve_mascot_pose(IDLE_SIG, celebrating, later)).toBe("happy");
    expect(resolve_mascot_pose({ ...IDLE_SIG, agent_running: true }, celebrating, later)).toBe(
      "working",
    );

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
    const base = BASE_INT.last_active_at;
    const start_at = base + MASCOT_TIMING.IDLE_ROUTINE_START_MS;
    expect(resolve_routine_mode("idle", base, base + 1_000)).toBeNull();
    expect(resolve_routine_mode("idle", base, start_at)).toBe("idle");
    expect(resolve_routine_mode("working", base, base)).toBe("working");
    expect(resolve_routine_mode("attention", base, start_at)).toBeNull();

    const from_left = step_mascot_routine(
      {
        mode: "idle",
        routine: null,
        x_ratio: 0,
        max_left: 400,
        dt_ms: MASCOT_TIMING.TICK_MS,
        now: start_at,
      },
      () => 0.2,
    );
    expect(from_left.routine.kind === "stroll" && from_left.routine.target_x_ratio > 0).toBe(true);
    expect(resolve_mascot_stance("idle", from_left.routine)).toBe("walk");
    expect(resolve_mascot_stance("working", from_left.routine)).toBe("stand");
    expect(resolve_mascot_stance("working", null, true)).toBe("jump");
    expect(resolve_mascot_stance("sleep", null, true)).toBe("stand");

    const target_x = from_left.routine.kind === "stroll" ? from_left.routine.target_x_ratio : 0;
    let cur = from_left;
    let t = start_at;
    for (let i = 0; i < 80 && cur.routine.kind === "stroll"; i++) {
      t += MASCOT_TIMING.TICK_MS;
      cur = step_mascot_routine(
        {
          mode: "idle",
          routine: cur.routine,
          x_ratio: cur.x_ratio,
          max_left: 400,
          dt_ms: MASCOT_TIMING.TICK_MS,
          now: t,
        },
        () => 0.5,
      );
    }
    expect(cur.routine.kind).toBe("rest");
    expect(cur.x_ratio).toBeCloseTo(target_x, 6);

    // 工作态先原位停留再走动；工作上身动作到期必换不连复读、离工作态清空
    const w1 = step_mascot_routine(
      {
        mode: "working",
        routine: null,
        x_ratio: 0.2,
        max_left: 400,
        dt_ms: MASCOT_TIMING.TICK_MS,
        now: base,
      },
      () => 0.2,
    );
    const w2 = step_mascot_routine(
      {
        mode: "working",
        routine: w1.routine,
        x_ratio: 0.2,
        max_left: 400,
        dt_ms: MASCOT_TIMING.TICK_MS,
        now: w1.routine.kind === "rest" ? w1.routine.until : base,
      },
      () => 0.2,
    );
    expect([
      w1.routine.kind,
      w2.routine.kind,
      resolve_mascot_stance("working", w2.routine),
    ]).toEqual(["rest", "stroll", "walk"]);

    const a1 = step_work_action(true, null, base, () => 0)!;
    expect(step_work_action(true, a1, a1.until - 1, () => 0)).toBe(a1);
    const a2 = step_work_action(true, a1, a1.until, () => 0)!;
    expect(a2.kind).not.toBe(a1.kind);
    expect(step_work_action(false, a2, a2.until - 1, () => 0)).toBeNull();

    const sit = step_mascot_routine(
      {
        mode: "idle",
        routine: null,
        x_ratio: 0.5,
        max_left: 20,
        dt_ms: MASCOT_TIMING.TICK_MS,
        now: start_at,
      },
      () => 0,
    );
    expect(resolve_mascot_stance("idle", sit.routine)).toBe("sit");
    expect(resolve_mascot_pose(IDLE_SIG, BASE_INT, base + MASCOT_TIMING.IDLE_TO_YAWN_MS)).toBe(
      "yawn",
    );
    expect(resolve_mascot_pose(IDLE_SIG, BASE_INT, base + MASCOT_TIMING.IDLE_TO_SLEEP_MS)).toBe(
      "sleep",
    );
    expect(resolve_tick_interval("sleep")).toBeGreaterThan(resolve_tick_interval("yawn"));
  });

  it("台词防复读、Tip 去重、气泡四级裁决与按任务类型分池的工作反馈排期符合契约", () => {
    const s_dizzy = pick_session_speech("dizzy", () => 0);
    expect(pick_session_speech("dizzy", () => 0).key).not.toBe(s_dizzy.key);

    const both = { search_model: true, media_model: true };
    expect(claim_session_mascot_tip({ search_model: false, media_model: false })).toBeNull();
    const tip = claim_session_mascot_tip(both, () => 0)!;
    expect(tip.id).toBe("search_model");
    expect(claim_session_mascot_tip(both, () => 0)?.id).toBe("media_model");
    expect(claim_session_mascot_tip(both)).toBeNull();

    const now = 20_000;
    const k1 = s_dizzy.key;
    const idle_i = { celebrating: false, happy_until: 0, work_speech_until: 0, speech: null };
    const celebrate_sp = { kind: "celebrate" as const, key: k1 };
    expect(
      resolve_mascot_bubble({
        pose: "dragging",
        interaction: { ...idle_i, celebrating: true, speech: celebrate_sp },
        show_star: true,
        active_tip: tip,
        now,
      }),
    ).toBeNull();
    expect(
      resolve_mascot_bubble({
        pose: "happy",
        interaction: { ...idle_i, celebrating: true, speech: celebrate_sp },
        show_star: true,
        active_tip: tip,
        now,
      }),
    ).toEqual({ kind: "star", speech_key: k1 });
    expect(
      resolve_mascot_bubble({
        pose: "pout",
        interaction: { ...idle_i, speech: { kind: "pout", key: k1 } },
        show_star: true,
        active_tip: tip,
        now,
      }),
    ).toEqual({ kind: "speech", speech_key: k1 });
    expect(
      resolve_mascot_bubble({
        pose: "working",
        interaction: {
          ...idle_i,
          work_speech_until: now + 3_000,
          speech: { kind: "working", key: k1 },
        },
        show_star: false,
        active_tip: tip,
        now,
      }),
    ).toEqual({ kind: "tip", tip });
    expect(
      resolve_mascot_bubble({
        pose: "working",
        interaction: {
          ...idle_i,
          work_speech_until: now + 3_000,
          speech: { kind: "batch_working", key: k1 },
        },
        show_star: false,
        active_tip: null,
        now,
      }),
    ).toEqual({ kind: "speech", speech_key: k1 });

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
