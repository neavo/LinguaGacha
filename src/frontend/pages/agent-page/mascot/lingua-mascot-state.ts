import type { LocaleKey } from "@shared/i18n";

/** 灵瓜娘桌宠节拍、超时与交互阈值常量。 */
export const MASCOT_TIMING = Object.freeze({
  TICK_MS: 100, // 活跃态 10fps 像素节拍
  SLEEP_TICK_MS: 400, // 趴睡态降频节拍，减少后台重绘
  IDLE_ROUTINE_START_MS: 5_000, // 空闲后进入自主轻日常的起点
  IDLE_TO_YAWN_MS: 60_000, // 空闲触发睡前伸懒腰阈值
  IDLE_TO_SLEEP_MS: 75_000, // 空闲进入趴睡阈值
  HAPPY_DURATION_MS: 3_000, // 单点摸头开心持续时长
  POUT_DURATION_MS: 3_000, // 连戳触发傲娇炸毛持续时长
  DIZZY_DURATION_MS: 3_000, // 高空坠落眩晕持续时长
  ERROR_DURATION_MS: 3_000, // 出错瞬时委屈持续时长
  TIP_DURATION_MS: 10_000, // 发消息后小 Tip 展示时长
  WORK_SPEECH_FIRST_MIN_MS: 18_000, // 长任务首次冒泡的最短等待时长（短任务不打扰）
  WORK_SPEECH_FIRST_MAX_MS: 28_000, // 长任务首次冒泡的最长等待时长
  WORK_SPEECH_INTERVAL_MIN_MS: 30_000, // 两次工作冒泡之间的最短静默间隔
  WORK_SPEECH_INTERVAL_MAX_MS: 50_000, // 两次工作冒泡之间的最长静默间隔
  WORK_SPEECH_DURATION_MS: 3_500, // 单次工作冒泡停留时长
  WORK_SPEECH_RETRY_DELAY_MS: 5_000, // 遇高优先级气泡占位时的顺延时长
  LAND_BOUNCE_MS: 240, // 落地压扁回弹时长
  DRAG_THRESHOLD_PX: 4, // 区分点击摸头与拖拽拎起的位移阈值
  POKE_COMBO_WINDOW_MS: 3_000, // 连续摸头计入连击的时间窗
  POKE_COMBO_POUT_COUNT: 3, // 连击达到此次数后触发傲娇炸毛
  DEFAULT_X_RATIO: 0.04, // 默认停靠左侧安全比例
  BUBBLE_FLIP_X_RATIO: 0.6, // 停靠超过横轨此比例时气泡翻至左上方
  BLINK_PERIOD_TICKS: 36, // 确定性眨眼周期（tick）
  BLINK_DURATION_TICKS: 2, // 单次闭眼持续（tick）
});

/** 自主节律模式：空闲漫步与任务期工作节律共用同一套步进器。 */
export type MascotRoutineMode = "idle" | "working";

/** 单种自主节律模式的时长、步程与速度配置。 */
type MascotRoutineProfile = Readonly<{
  first_rest_min_ms: number; // 进入该模式后的首次停顿下限（0 表示直接开始活动）
  first_rest_max_ms: number;
  rest_min_ms: number; // 两次活动之间的最短停顿时长
  rest_max_ms: number;
  sit_min_ms: number; // 坐边晃脚最短持续时长
  sit_max_ms: number;
  stroll_probability: number; // 抽中小步走动的概率（其余为坐边晃脚）
  stroll_min_step_px: number; // 单次最小横向步程，避免原地小幅挪动像抽搐
  stroll_max_step_px: number; // 单次最大横向步程，短步高频更灵动且不抢视线
  stroll_speed_min_px_s: number; // 走动最慢小碎步速度（px/s）
  stroll_speed_max_px_s: number; // 走动最快小碎步速度（px/s）
}>;

/** 空闲与工作态的自主节律配置表：短步高频，工作态首次先稳住专心干活。 */
export const MASCOT_ROUTINE_PROFILES: Readonly<Record<MascotRoutineMode, MascotRoutineProfile>> =
  Object.freeze({
    idle: Object.freeze({
      first_rest_min_ms: 0,
      first_rest_max_ms: 0,
      rest_min_ms: 1_800,
      rest_max_ms: 4_200,
      sit_min_ms: 2_500,
      sit_max_ms: 5_000,
      stroll_probability: 0.72,
      stroll_min_step_px: 32,
      stroll_max_step_px: 110,
      stroll_speed_min_px_s: 28,
      stroll_speed_max_px_s: 40,
    }),
    working: Object.freeze({
      first_rest_min_ms: 3_000,
      first_rest_max_ms: 5_000,
      rest_min_ms: 2_800,
      rest_max_ms: 5_500,
      sit_min_ms: 3_000,
      sit_max_ms: 5_500,
      stroll_probability: 0.65,
      stroll_min_step_px: 28,
      stroll_max_step_px: 88,
      stroll_speed_min_px_s: 26,
      stroll_speed_max_px_s: 38,
    }),
  });

/** 全部 11 种离散状态/情绪姿态（按 resolve_mascot_pose 优先级从高到低排列）。 */
export const ALL_MASCOT_POSES = Object.freeze([
  "dragging",
  "dizzy",
  "pout",
  "happy",
  "attention",
  "batch_working",
  "working",
  "error",
  "sleep",
  "yawn",
  "idle",
] as const);

export type MascotPose = (typeof ALL_MASCOT_POSES)[number];

/** 地面与自主跨阶对应的下半身姿势，与 pose 正交组合。 */
export const ALL_MASCOT_STANCES = Object.freeze(["stand", "sit", "walk", "jump"] as const);

export type MascotStance = (typeof ALL_MASCOT_STANCES)[number];

/** 来自 Agent 与批量任务运行态的外部输入信号。 */
export type MascotSignals = Readonly<{
  agent_running: boolean;
  batch_running: boolean;
  attention: boolean;
  has_error: boolean;
}>;

/** 自主节律阶段的瞬时活动：原位停顿、坐边晃脚或迈向新落脚点（绑定归属模式防止跨态串用）。 */
export type MascotRoutine = Readonly<
  | { mode: MascotRoutineMode; kind: "rest"; until: number }
  | { mode: MascotRoutineMode; kind: "sit"; until: number }
  | { mode: MascotRoutineMode; kind: "stroll"; target_x_ratio: number; speed_px_s: number }
>;

/** 桌宠局部交互时间窗与持久状态。 */
export type MascotInteraction = Readonly<{
  dragging: boolean;
  celebrating: boolean; // 任务或导出成功后的持久开心态
  happy_until: number;
  pout_until: number;
  dizzy_until: number;
  error_until: number;
  land_until: number;
  last_active_at: number;
  routine: MascotRoutine | null; // 当前自主节律，被高优先级姿态打断时清空
  work_speech_at: number; // 下一次工作偶尔反馈的计划时刻（0 表示未排期）
  work_speech_until: number; // 当前工作反馈气泡的截止时刻（0 表示未展示）
}>;

/** 传入像素绘制层的单帧快照。 */
export type MascotFrame = Readonly<{
  pose: MascotPose;
  stance: MascotStance;
  tick: number;
  blink: boolean;
  bouncing: boolean;
}>;

/** 单次摸头连击结算结果。 */
export type PokeReaction = Readonly<{
  kind: "happy" | "pout";
  count: number;
  at: number;
}>;

/** 单拍推进自主节律所需的输入快照。 */
type RoutineStepInput = Readonly<{
  mode: MascotRoutineMode;
  routine: MascotRoutine | null;
  x_ratio: number;
  max_left: number;
  dt_ms: number;
  now: number;
}>;

/** 单拍推进自主节律后的新状态与横轨比例。 */
type RoutineStepResult = Readonly<{
  routine: MascotRoutine;
  x_ratio: number;
}>;

/** 单拍推进工作期偶尔反馈气泡所需的输入快照。 */
type WorkSpeechStepInput = Readonly<{
  pose: MascotPose;
  work_speech_at: number;
  work_speech_until: number;
  blocked: boolean; // 当前是否被高优先级气泡（如模型小 Tip）占位
  now: number;
}>;

/** 单拍推进工作期偶尔反馈后的时间窗与触发结果。 */
type WorkSpeechStepResult = Readonly<{
  work_speech_at: number;
  work_speech_until: number;
  trigger_kind: "working" | "batch_working" | null;
}>;

/** 判断姿态是否处于任务工作态（Agent 思考或批量翻译）。 */
function is_working_pose(pose: MascotPose): pose is "working" | "batch_working" {
  return pose === "working" || pose === "batch_working";
}

/** 将外部或测试注入的随机数钳制到 [0, 1) 合法区间。 */
function clamp_unit_random(random: () => number): number {
  return Math.max(0, Math.min(0.999999, random()));
}

/** 按均匀分布生成 [min, max] 区间内的随机数值。 */
function random_in_range(min: number, max: number, random: () => number): number {
  return min + clamp_unit_random(random) * (max - min);
}

/** 按固定优先级将运行态与局部交互映射为单一离散状态姿态。 */
export function resolve_mascot_pose(
  signals: MascotSignals,
  interaction: MascotInteraction,
  now: number,
): MascotPose {
  if (interaction.dragging) return "dragging";
  if (now < interaction.dizzy_until) return "dizzy";
  if (now < interaction.pout_until) return "pout";
  if (now < interaction.happy_until) return "happy";
  if (signals.attention) return "attention";
  if (signals.batch_running) return "batch_working";
  if (signals.agent_running) return "working";
  if (signals.has_error || now < interaction.error_until) return "error";
  // 任务或导出成功后的喜悦一直保留到下一次状态切换或交互。
  if (interaction.celebrating) return "happy";

  const idle_ms = Math.max(0, now - interaction.last_active_at);
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_SLEEP_MS) return "sleep";
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_YAWN_MS) return "yawn";
  return "idle";
}

/** 判断当前姿态是否允许自主节律并返回对应模式。 */
export function resolve_routine_mode(
  pose: MascotPose,
  last_active_at: number,
  now: number,
): MascotRoutineMode | null {
  if (is_working_pose(pose)) return "working";
  if (pose === "idle" && now - last_active_at >= MASCOT_TIMING.IDLE_ROUTINE_START_MS) {
    return "idle";
  }
  return null;
}

/** 根据当前姿态、自主节律与自主跨阶状态映射下半身姿势，非自主态恒为站立基准。 */
export function resolve_mascot_stance(
  pose: MascotPose,
  routine: MascotRoutine | null,
  hopping = false,
): MascotStance {
  if (hopping && pose !== "dragging" && pose !== "sleep") return "jump";
  if (routine === null) return "stand";
  const expected_mode: MascotRoutineMode | null = is_working_pose(pose)
    ? "working"
    : pose === "idle"
      ? "idle"
      : null;
  if (expected_mode === null || routine.mode !== expected_mode) return "stand";
  if (routine.kind === "sit") return "sit";
  if (routine.kind === "stroll") return "walk";
  return "stand";
}

/** 打盹态降频以减少后台重绘，其余活跃态保持 10fps 像素节拍。 */
export function resolve_tick_interval(pose: MascotPose): number {
  return pose === "sleep" ? MASCOT_TIMING.SLEEP_TICK_MS : MASCOT_TIMING.TICK_MS;
}

/** 使用确定性周期控制眨眼，避免随机状态难以预测和复现。 */
export function is_blinking_tick(tick: number): boolean {
  const step = Math.abs(Math.trunc(tick)) % MASCOT_TIMING.BLINK_PERIOD_TICKS;
  return step >= MASCOT_TIMING.BLINK_PERIOD_TICKS - MASCOT_TIMING.BLINK_DURATION_TICKS;
}

/** 短时间内连续摸头累计至阈值后触发傲娇炸毛并清零连击，单点零延迟触发开心。 */
export function resolve_poke_reaction(
  prev_count: number,
  prev_at: number,
  now: number,
): PokeReaction {
  const within_window = prev_count > 0 && now - prev_at <= MASCOT_TIMING.POKE_COMBO_WINDOW_MS;
  const next_count = within_window ? prev_count + 1 : 1;
  if (next_count >= MASCOT_TIMING.POKE_COMBO_POUT_COUNT) {
    return { kind: "pout", count: 0, at: now };
  }
  return { kind: "happy", count: next_count, at: now };
}

/**
 * 在横轨合法区间内按步程范围均匀采样下一次走动目标比例：
 * 排除离当前位过近的区间，靠墙侧自动缩小权重并转向开阔侧，横轨过窄时返回 null。
 */
function pick_stroll_target_x_ratio(
  current_x_ratio: number,
  max_left: number,
  profile: MascotRoutineProfile,
  random: () => number,
): number | null {
  const current_x = clamp_x_ratio(current_x_ratio) * max_left;
  const left_min = Math.max(0, current_x - profile.stroll_max_step_px);
  const left_max = current_x - profile.stroll_min_step_px;
  const left_span = Math.max(0, left_max - left_min);

  const right_min = current_x + profile.stroll_min_step_px;
  const right_max = Math.min(max_left, current_x + profile.stroll_max_step_px);
  const right_span = Math.max(0, right_max - right_min);

  const total_span = left_span + right_span;
  if (total_span <= 0) return null;

  const offset = clamp_unit_random(random) * total_span;
  const target_x = offset < left_span ? left_min + offset : right_min + (offset - left_span);
  return clamp_x_ratio(target_x / max_left);
}

/** 创建一段随机时长的原位停顿。 */
function create_routine_rest(
  mode: MascotRoutineMode,
  min_ms: number,
  max_ms: number,
  now: number,
  random: () => number,
): MascotRoutine {
  return {
    mode,
    kind: "rest",
    until: now + Math.round(random_in_range(min_ms, max_ms, random)),
  };
}

/** 随机抽取下一项自主活动（走动或坐边晃脚）；横轨过窄无法成步时退化为坐边晃脚。 */
function pick_next_routine_activity(
  mode: MascotRoutineMode,
  profile: MascotRoutineProfile,
  x_ratio: number,
  max_left: number,
  now: number,
  random: () => number,
): MascotRoutine {
  if (clamp_unit_random(random) < profile.stroll_probability) {
    const target_x_ratio = pick_stroll_target_x_ratio(x_ratio, max_left, profile, random);
    if (target_x_ratio !== null) {
      return {
        mode,
        kind: "stroll",
        target_x_ratio,
        speed_px_s: random_in_range(
          profile.stroll_speed_min_px_s,
          profile.stroll_speed_max_px_s,
          random,
        ),
      };
    }
  }
  return {
    mode,
    kind: "sit",
    until: now + Math.round(random_in_range(profile.sit_min_ms, profile.sit_max_ms, random)),
  };
}

/** 单拍推进空闲或工作期的自主节律：走动时直接推进横轨位置，抵达或结束后转入随机停顿。 */
export function step_mascot_routine(
  input: RoutineStepInput,
  random: () => number = Math.random,
): RoutineStepResult {
  const current_x_ratio = clamp_x_ratio(input.x_ratio);
  const { mode, routine, max_left, now } = input;
  const profile = MASCOT_ROUTINE_PROFILES[mode];

  // 刚进入新模式时按配置决定是先稳住停顿片刻还是直接开始活动。
  if (routine === null || routine.mode !== mode) {
    const next_routine =
      profile.first_rest_max_ms > 0
        ? create_routine_rest(
            mode,
            profile.first_rest_min_ms,
            profile.first_rest_max_ms,
            now,
            random,
          )
        : pick_next_routine_activity(mode, profile, current_x_ratio, max_left, now, random);
    return { routine: next_routine, x_ratio: current_x_ratio };
  }

  if (routine.kind === "rest") {
    return now < routine.until
      ? { routine, x_ratio: current_x_ratio }
      : {
          routine: pick_next_routine_activity(
            mode,
            profile,
            current_x_ratio,
            max_left,
            now,
            random,
          ),
          x_ratio: current_x_ratio,
        };
  }

  if (routine.kind === "sit") {
    return now < routine.until
      ? { routine, x_ratio: current_x_ratio }
      : {
          routine: create_routine_rest(mode, profile.rest_min_ms, profile.rest_max_ms, now, random),
          x_ratio: current_x_ratio,
        };
  }

  // 走动态：步长钳制在两拍以内，防止切回标签页或主线程抖动时单步瞬移。
  if (max_left <= 0) {
    return {
      routine: create_routine_rest(mode, profile.rest_min_ms, profile.rest_max_ms, now, random),
      x_ratio: current_x_ratio,
    };
  }
  const clamped_dt_ms = Math.max(0, Math.min(MASCOT_TIMING.TICK_MS * 2, input.dt_ms));
  const delta_px = (routine.target_x_ratio - current_x_ratio) * max_left;
  const step_px = routine.speed_px_s * (clamped_dt_ms / 1_000);
  if (Math.abs(delta_px) <= step_px) {
    return {
      routine: create_routine_rest(mode, profile.rest_min_ms, profile.rest_max_ms, now, random),
      x_ratio: routine.target_x_ratio,
    };
  }
  const next_x_ratio = clamp_x_ratio(current_x_ratio + (Math.sign(delta_px) * step_px) / max_left);
  return { routine, x_ratio: next_x_ratio };
}

/** 推进长任务期的偶尔工作反馈排期：离开工作态立即清零，遇高优先级气泡占位时顺延。 */
export function step_work_speech(
  input: WorkSpeechStepInput,
  random: () => number = Math.random,
): WorkSpeechStepResult {
  const { pose, work_speech_at, work_speech_until, blocked, now } = input;
  if (!is_working_pose(pose)) {
    return { work_speech_at: 0, work_speech_until: 0, trigger_kind: null };
  }

  if (work_speech_at === 0) {
    return {
      work_speech_at:
        now +
        Math.round(
          random_in_range(
            MASCOT_TIMING.WORK_SPEECH_FIRST_MIN_MS,
            MASCOT_TIMING.WORK_SPEECH_FIRST_MAX_MS,
            random,
          ),
        ),
      work_speech_until: 0,
      trigger_kind: null,
    };
  }

  if (now < work_speech_until) {
    return { work_speech_at, work_speech_until, trigger_kind: null };
  }

  if (now >= work_speech_at) {
    if (blocked) {
      return {
        work_speech_at: now + MASCOT_TIMING.WORK_SPEECH_RETRY_DELAY_MS,
        work_speech_until: 0,
        trigger_kind: null,
      };
    }
    const next_until = now + MASCOT_TIMING.WORK_SPEECH_DURATION_MS;
    const next_at =
      next_until +
      Math.round(
        random_in_range(
          MASCOT_TIMING.WORK_SPEECH_INTERVAL_MIN_MS,
          MASCOT_TIMING.WORK_SPEECH_INTERVAL_MAX_MS,
          random,
        ),
      );
    return {
      work_speech_at: next_at,
      work_speech_until: next_until,
      trigger_kind: pose,
    };
  }

  return { work_speech_at, work_speech_until: 0, trigger_kind: null };
}

/** 将横轨归一化比例钳制到 [0, 1] 合法区间。 */
export function clamp_x_ratio(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 解析本机存储的停靠比例，缺失或非法值回退至默认左侧安全位。 */
export function parse_x_ratio(raw: string | null): number {
  if (raw === null || raw.trim() === "") return MASCOT_TIMING.DEFAULT_X_RATIO;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clamp_x_ratio(parsed) : MASCOT_TIMING.DEFAULT_X_RATIO;
}

/** 可伴随气泡台词的离散姿态类别。 */
export type MascotSpeechKind =
  | "celebrate"
  | "happy"
  | "pout"
  | "bump"
  | "dizzy"
  | "working"
  | "batch_working";

/** 当前姿态携带的一条台词词典引用。 */
export type MascotSpeech = Readonly<{
  kind: MascotSpeechKind;
  key: LocaleKey;
}>;

/** 气泡相对桌宠头顶的水平展开朝向。 */
export type MascotBubbleSide = "right" | "left";

/** 全部功能性小 Tip 标识。 */
const ALL_MASCOT_TIP_IDS = Object.freeze(["search_model", "media_model"] as const);

/** 功能性小 Tip 的唯一标识。 */
export type MascotTipId = (typeof ALL_MASCOT_TIP_IDS)[number];

/** 发消息后展示的单条功能性小 Tip 快照。 */
export type MascotTip = Readonly<{
  id: MascotTipId;
  key: LocaleKey;
}>;

/** 各功能性小 Tip 是否适用的只读环境信号。 */
export type MascotTipContext = Readonly<Record<MascotTipId, boolean>>;

/** 桌宠头顶同一时刻仅呈现一种气泡视图。 */
export type MascotBubble = Readonly<
  | { kind: "speech"; speech_key: LocaleKey }
  | { kind: "star"; speech_key: LocaleKey | null }
  | { kind: "tip"; tip: MascotTip }
>;

/** 各功能性小 Tip 对应的台词词典键池。 */
const MASCOT_TIP_KEYS: Readonly<Record<MascotTipId, readonly LocaleKey[]>> = Object.freeze({
  search_model: Object.freeze([
    "agent_page.mascot.tips.search_model.a",
    "agent_page.mascot.tips.search_model.b",
  ] as const),
  media_model: Object.freeze([
    "agent_page.mascot.tips.media_model.a",
    "agent_page.mascot.tips.media_model.b",
  ] as const),
});

// 本次应用会话内已展示过的小 Tip 集合，跨工程切换与重挂载不重复提示。
const shown_session_mascot_tips = new Set<MascotTipId>();

/** 按钳制后的 [0, 1) 随机数从非空只读列表中抽取一项。 */
function pick_random_item<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(clamp_unit_random(random) * items.length)]!;
}

/** 从当前满足条件且尚未展示过的小 Tips 中随机抽取一条，并随机选一个台词版本。 */
export function pick_mascot_tip(
  context: MascotTipContext,
  shown_ids: ReadonlySet<MascotTipId>,
  random: () => number = Math.random,
): MascotTip | null {
  const candidates = ALL_MASCOT_TIP_IDS.filter((id) => !shown_ids.has(id) && context[id]);
  if (candidates.length === 0) return null;
  const id = pick_random_item(candidates, random);
  return { id, key: pick_random_item(MASCOT_TIP_KEYS[id], random) };
}

/** 在当前应用会话中认领一条尚未展示的小 Tip，抽完即止。 */
export function claim_session_mascot_tip(
  context: MascotTipContext,
  random: () => number = Math.random,
): MascotTip | null {
  const picked = pick_mascot_tip(context, shown_session_mascot_tips, random);
  if (picked !== null) {
    shown_session_mascot_tips.add(picked.id);
  }
  return picked;
}

/** 重置模块级小 Tip 展示记录，供单元测试隔离用例状态。 */
export function reset_session_mascot_tips_for_tests(): void {
  shown_session_mascot_tips.clear();
}

/** 各触发场景对应的台词词典键池。 */
const MASCOT_SPEECH_KEYS: Readonly<Record<MascotSpeechKind, readonly LocaleKey[]>> = Object.freeze({
  celebrate: Object.freeze([
    "agent_page.mascot.celebrate.a",
    "agent_page.mascot.celebrate.b",
    "agent_page.mascot.celebrate.c",
    "agent_page.mascot.celebrate.d",
  ] as const),
  happy: Object.freeze([
    "agent_page.mascot.happy.a",
    "agent_page.mascot.happy.b",
    "agent_page.mascot.happy.c",
  ] as const),
  pout: Object.freeze([
    "agent_page.mascot.pout.a",
    "agent_page.mascot.pout.b",
    "agent_page.mascot.pout.c",
  ] as const),
  bump: Object.freeze([
    "agent_page.mascot.bump.a",
    "agent_page.mascot.bump.b",
    "agent_page.mascot.bump.c",
  ] as const),
  dizzy: Object.freeze(["agent_page.mascot.dizzy.a", "agent_page.mascot.dizzy.b"] as const),
  working: Object.freeze([
    "agent_page.mascot.working.a",
    "agent_page.mascot.working.b",
    "agent_page.mascot.working.c",
  ] as const),
  batch_working: Object.freeze([
    "agent_page.mascot.batch_working.a",
    "agent_page.mascot.batch_working.b",
    "agent_page.mascot.batch_working.c",
  ] as const),
});

/** 从对应台词池随机抽取一句，候选多于一条时排除上一句避免连续复读。 */
export function pick_mascot_speech_key(
  kind: MascotSpeechKind,
  last_key: LocaleKey | null,
  random: () => number = Math.random,
): LocaleKey {
  const pool = MASCOT_SPEECH_KEYS[kind];
  const candidates =
    pool.length > 1 && last_key !== null ? pool.filter((key) => key !== last_key) : pool;
  return pick_random_item(candidates, random);
}

/** 解析交互与庆祝等高优先级姿态当前应生效的台词类别。 */
function resolve_priority_speech_kind(
  pose: MascotPose,
  interaction: Pick<MascotInteraction, "celebrating" | "happy_until">,
  speech: MascotSpeech | null,
  now: number,
): MascotSpeechKind | null {
  if (pose === "dizzy") return "dizzy";
  // 轻撞未晕复用 pout 姿态与时间窗，按触发来源区分炸毛与「哎呀」台词。
  if (pose === "pout") return speech?.kind === "bump" ? "bump" : "pout";
  if (pose === "happy") {
    if (now < interaction.happy_until) return "happy";
    if (interaction.celebrating) return "celebrate";
  }
  return null;
}

/**
 * 合成当前可见的单一气泡视图：
 * 拖拽与飞行悬空期隐藏；优先级为交互/庆祝台词 > 导出点星 > 小 Tip > 工作偶尔反馈。
 */
export function resolve_mascot_bubble(
  options: Readonly<{
    pose: MascotPose;
    interaction: Pick<MascotInteraction, "celebrating" | "happy_until" | "work_speech_until">;
    speech: MascotSpeech | null;
    show_star: boolean;
    active_tip: MascotTip | null;
    now: number;
  }>,
): MascotBubble | null {
  if (options.pose === "dragging") return null;
  const priority_kind = resolve_priority_speech_kind(
    options.pose,
    options.interaction,
    options.speech,
    options.now,
  );
  const priority_speech =
    priority_kind !== null && options.speech?.kind === priority_kind ? options.speech : null;
  if (options.show_star && priority_speech?.kind === "celebrate") {
    return { kind: "star", speech_key: priority_speech.key };
  }
  if (priority_speech !== null) {
    return { kind: "speech", speech_key: priority_speech.key };
  }
  if (options.show_star) {
    return { kind: "star", speech_key: null };
  }
  if (options.active_tip !== null) {
    return { kind: "tip", tip: options.active_tip };
  }
  if (
    is_working_pose(options.pose) &&
    options.now < options.interaction.work_speech_until &&
    options.speech?.kind === options.pose
  ) {
    return { kind: "speech", speech_key: options.speech.key };
  }
  return null;
}

/** 靠近横轨右侧时翻至左上方展开，避免气泡越出阅读栏右界。 */
export function resolve_bubble_side(effective_left: number, max_left: number): MascotBubbleSide {
  return max_left > 0 && effective_left / max_left > MASCOT_TIMING.BUBBLE_FLIP_X_RATIO
    ? "left"
    : "right";
}
