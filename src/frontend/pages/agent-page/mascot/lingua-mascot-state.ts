import type { LocaleKey } from "@shared/i18n";

/** 灵瓜娘桌宠节拍、超时与交互阈值常量。 */
export const MASCOT_TIMING = Object.freeze({
  TICK_MS: 100, // 活跃态 10fps 像素节拍
  SLEEP_TICK_MS: 400, // 趴睡态降频节拍，减少后台重绘
  IDLE_ROUTINE_START_MS: 6_000, // 空闲后进入随机轻日常的起点
  IDLE_REST_MIN_MS: 2_500, // 两次轻日常之间的最短停顿时长
  IDLE_REST_MAX_MS: 6_500, // 两次轻日常之间的最长停顿时长
  IDLE_SIT_MIN_MS: 3_000, // 坐边晃脚最短持续时长
  IDLE_SIT_MAX_MS: 6_000, // 坐边晃脚最长持续时长
  IDLE_STROLL_PROBABILITY: 0.68, // 轻日常抽中散步的概率（其余为坐边晃脚）
  IDLE_TO_YAWN_MS: 60_000, // 空闲触发睡前伸懒腰阈值
  IDLE_TO_SLEEP_MS: 75_000, // 空闲进入趴睡阈值
  HAPPY_DURATION_MS: 3_000, // 单点摸头开心持续时长
  POUT_DURATION_MS: 3_000, // 连戳触发傲娇炸毛持续时长
  DIZZY_DURATION_MS: 3_000, // 高空坠落眩晕持续时长
  ERROR_DURATION_MS: 3_000, // 出错瞬时委屈持续时长
  TIP_DURATION_MS: 10_000, // 发消息后小 Tip 展示时长
  LAND_BOUNCE_MS: 240, // 落地压扁回弹时长
  DRAG_THRESHOLD_PX: 4, // 区分点击摸头与拖拽拎起的位移阈值
  POKE_COMBO_WINDOW_MS: 3_000, // 连续摸头计入连击的时间窗
  POKE_COMBO_POUT_COUNT: 3, // 连击达到此次数后触发傲娇炸毛
  STROLL_MIN_STEP_PX: 48, // 单次散步最小横向步程，避免原地小幅挪动像抽搐
  STROLL_MAX_STEP_PX: 220, // 单次散步最大横向步程，兼顾自由游走与克制感
  STROLL_SPEED_MIN_PX_S: 24, // 散步最慢小碎步速度（px/s）
  STROLL_SPEED_MAX_PX_S: 36, // 散步最快小碎步速度（px/s）
  DEFAULT_X_RATIO: 0.04, // 默认停靠左侧安全比例
  BUBBLE_FLIP_X_RATIO: 0.6, // 停靠超过横轨此比例时气泡翻至左上方
  BLINK_PERIOD_TICKS: 36, // 确定性眨眼周期（tick）
  BLINK_DURATION_TICKS: 2, // 单次闭眼持续（tick）
});

/** 全部 13 种离散姿态（按 resolve_mascot_pose 优先级从高到低排列）。 */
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
  "sit",
  "stroll",
  "idle",
] as const);

export type MascotPose = (typeof ALL_MASCOT_POSES)[number];

/** 来自 Agent 与批量任务运行态的外部输入信号。 */
export type MascotSignals = Readonly<{
  agent_running: boolean;
  batch_running: boolean;
  attention: boolean;
  has_error: boolean;
}>;

/** 空闲轻日常阶段的瞬时活动：随机停顿发呆、原地坐边晃脚或迈向新落脚点。 */
export type MascotIdleRoutine = Readonly<
  | { kind: "rest"; until: number }
  | { kind: "sit"; until: number }
  | { kind: "stroll"; target_x_ratio: number; speed_px_s: number }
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
  idle_routine: MascotIdleRoutine | null; // 当前空闲轻日常，活跃或打断时清空
}>;

/** 传入像素绘制层的单帧快照。 */
export type MascotFrame = Readonly<{
  pose: MascotPose;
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

/** 单拍推进空闲轻日常所需的输入快照。 */
export type IdleRoutineStepInput = Readonly<{
  routine: MascotIdleRoutine | null;
  x_ratio: number;
  max_left: number;
  dt_ms: number;
  now: number;
}>;

/** 单拍推进空闲轻日常后的新状态与横轨比例。 */
export type IdleRoutineStepResult = Readonly<{
  routine: MascotIdleRoutine;
  x_ratio: number;
}>;

/** 将外部或测试注入的随机数钳制到 [0, 1) 合法区间。 */
function clamp_unit_random(random: () => number): number {
  return Math.max(0, Math.min(0.999999, random()));
}

/** 按均匀分布生成 [min, max] 区间内的随机数值。 */
function random_in_range(min: number, max: number, random: () => number): number {
  return min + clamp_unit_random(random) * (max - min);
}

/** 按固定优先级将运行态与局部交互映射为单一离散姿态。 */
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
  if (idle_ms < MASCOT_TIMING.IDLE_ROUTINE_START_MS) return "idle";
  if (interaction.idle_routine?.kind === "sit") return "sit";
  if (interaction.idle_routine?.kind === "stroll") return "stroll";
  return "idle";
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
 * 在横轨合法区间内按步程范围均匀采样下一次散步目标比例：
 * 排除离当前位过近的区间，靠墙侧自动缩小权重并转向开阔侧，横轨过窄时返回 null。
 */
function pick_stroll_target_x_ratio(
  current_x_ratio: number,
  max_left: number,
  random: () => number,
): number | null {
  const current_x = clamp_x_ratio(current_x_ratio) * max_left;
  const left_min = Math.max(0, current_x - MASCOT_TIMING.STROLL_MAX_STEP_PX);
  const left_max = current_x - MASCOT_TIMING.STROLL_MIN_STEP_PX;
  const left_span = Math.max(0, left_max - left_min);

  const right_min = current_x + MASCOT_TIMING.STROLL_MIN_STEP_PX;
  const right_max = Math.min(max_left, current_x + MASCOT_TIMING.STROLL_MAX_STEP_PX);
  const right_span = Math.max(0, right_max - right_min);

  const total_span = left_span + right_span;
  if (total_span <= 0) return null;

  const offset = clamp_unit_random(random) * total_span;
  const target_x = offset < left_span ? left_min + offset : right_min + (offset - left_span);
  return clamp_x_ratio(target_x / max_left);
}

/** 创建一段随机时长的待机停顿。 */
function create_idle_rest(now: number, random: () => number): MascotIdleRoutine {
  return {
    kind: "rest",
    until:
      now +
      Math.round(
        random_in_range(MASCOT_TIMING.IDLE_REST_MIN_MS, MASCOT_TIMING.IDLE_REST_MAX_MS, random),
      ),
  };
}

/** 随机抽取下一项轻日常（散步或坐边晃脚）；横轨过窄无法成步时退化为坐边晃脚。 */
function pick_next_idle_activity(
  x_ratio: number,
  max_left: number,
  now: number,
  random: () => number,
): MascotIdleRoutine {
  if (clamp_unit_random(random) < MASCOT_TIMING.IDLE_STROLL_PROBABILITY) {
    const target_x_ratio = pick_stroll_target_x_ratio(x_ratio, max_left, random);
    if (target_x_ratio !== null) {
      return {
        kind: "stroll",
        target_x_ratio,
        speed_px_s: random_in_range(
          MASCOT_TIMING.STROLL_SPEED_MIN_PX_S,
          MASCOT_TIMING.STROLL_SPEED_MAX_PX_S,
          random,
        ),
      };
    }
  }
  return {
    kind: "sit",
    until:
      now +
      Math.round(
        random_in_range(MASCOT_TIMING.IDLE_SIT_MIN_MS, MASCOT_TIMING.IDLE_SIT_MAX_MS, random),
      ),
  };
}

/** 单拍推进空闲轻日常：散步时直接推进真实横轨位置，抵达目标或结束后进入随机停顿。 */
export function step_idle_routine(
  input: IdleRoutineStepInput,
  random: () => number = Math.random,
): IdleRoutineStepResult {
  const current_x_ratio = clamp_x_ratio(input.x_ratio);
  const { routine, max_left, now } = input;

  if (routine === null || (routine.kind === "rest" && now >= routine.until)) {
    return {
      routine: pick_next_idle_activity(current_x_ratio, max_left, now, random),
      x_ratio: current_x_ratio,
    };
  }

  if (routine.kind === "rest") {
    return { routine, x_ratio: current_x_ratio };
  }

  if (routine.kind === "sit") {
    return now < routine.until
      ? { routine, x_ratio: current_x_ratio }
      : { routine: create_idle_rest(now, random), x_ratio: current_x_ratio };
  }

  // 散步态：步长钳制在两拍以内，防止主线程抖动或切回窗口时单步瞬移。
  if (max_left <= 0) {
    return { routine: create_idle_rest(now, random), x_ratio: current_x_ratio };
  }
  const clamped_dt_ms = Math.max(0, Math.min(MASCOT_TIMING.TICK_MS * 2, input.dt_ms));
  const delta_px = (routine.target_x_ratio - current_x_ratio) * max_left;
  const step_px = routine.speed_px_s * (clamped_dt_ms / 1_000);
  if (Math.abs(delta_px) <= step_px) {
    return {
      routine: create_idle_rest(now, random),
      x_ratio: routine.target_x_ratio,
    };
  }
  const next_x_ratio = clamp_x_ratio(current_x_ratio + (Math.sign(delta_px) * step_px) / max_left);
  return { routine, x_ratio: next_x_ratio };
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
export type MascotSpeechKind = "celebrate" | "happy" | "pout" | "bump" | "dizzy";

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

/** 根据当前离散姿态与交互状态，解析此刻应当生效的台词类别。 */
function resolve_active_speech_kind(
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
 * 拖拽与飞行悬空期隐藏；台词生命周期严格跟随当前姿态；优先级为姿态台词 > 导出点星 > 小 Tip。
 */
export function resolve_mascot_bubble(
  options: Readonly<{
    pose: MascotPose;
    interaction: Pick<MascotInteraction, "celebrating" | "happy_until">;
    speech: MascotSpeech | null;
    show_star: boolean;
    active_tip: MascotTip | null;
    now: number;
  }>,
): MascotBubble | null {
  if (options.pose === "dragging") return null;
  const active_kind = resolve_active_speech_kind(
    options.pose,
    options.interaction,
    options.speech,
    options.now,
  );
  const active_speech =
    active_kind !== null && options.speech?.kind === active_kind ? options.speech : null;
  if (options.show_star && active_speech?.kind === "celebrate") {
    return { kind: "star", speech_key: active_speech.key };
  }
  if (active_speech !== null) {
    return { kind: "speech", speech_key: active_speech.key };
  }
  if (options.show_star) {
    return { kind: "star", speech_key: null };
  }
  if (options.active_tip !== null) {
    return { kind: "tip", tip: options.active_tip };
  }
  return null;
}

/** 靠近横轨右侧时翻至左上方展开，避免气泡越出阅读栏右界。 */
export function resolve_bubble_side(effective_left: number, max_left: number): MascotBubbleSide {
  return max_left > 0 && effective_left / max_left > MASCOT_TIMING.BUBBLE_FLIP_X_RATIO
    ? "left"
    : "right";
}
