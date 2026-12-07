import type { LocaleKey } from "@shared/i18n";

/** 灵瓜娘桌宠节拍、超时与交互阈值常量。 */
export const MASCOT_TIMING = Object.freeze({
  TICK_MS: 100, // 活跃态 10fps 像素节拍
  SLEEP_TICK_MS: 400, // 趴睡态降频节拍，减少后台重绘
  IDLE_ROUTINE_START_MS: 10_000, // 空闲后进入轻日常循环的起点
  IDLE_ROUTINE_CYCLE_MS: 14_000, // 每轮轻日常总周期
  IDLE_ROUTINE_WARMUP_MS: 2_500, // 每轮轻日常前段停留待机时长
  IDLE_ROUTINE_ACTIVE_MS: 4_500, // 每轮轻日常动作持续时长
  IDLE_TO_YAWN_MS: 35_000, // 空闲触发睡前伸懒腰阈值
  IDLE_TO_SLEEP_MS: 45_000, // 空闲进入趴睡阈值
  HAPPY_DURATION_MS: 3_000, // 单点摸头开心持续时长
  POUT_DURATION_MS: 3_000, // 连戳触发傲娇炸毛持续时长
  DIZZY_DURATION_MS: 3_000, // 高空坠落眩晕持续时长
  ERROR_DURATION_MS: 3_000, // 出错瞬时委屈持续时长
  TIP_DURATION_MS: 10_000, // 发消息后小 Tip 展示时长
  LAND_BOUNCE_MS: 240, // 落地压扁回弹时长
  DRAG_THRESHOLD_PX: 4, // 区分点击摸头与拖拽拎起的位移阈值
  POKE_COMBO_WINDOW_MS: 3_000, // 连续摸头计入连击的时间窗
  POKE_COMBO_POUT_COUNT: 3, // 连击达到此次数后触发傲娇炸毛
  DIZZY_LIFT_THRESHOLD_PX: 200, // 触发高空眩晕的最小拎起高度
  STROLL_MAX_OFFSET_PX: 48, // 小碎步往返最大横向位移
  DEFAULT_X_RATIO: 0.04, // 默认停靠左侧安全比例
  BUBBLE_FLIP_X_RATIO: 0.6, // 停靠超过横轨此比例时气泡翻至左上方
  BLINK_PERIOD_TICKS: 36, // 确定性眨眼周期（tick）
  BLINK_DURATION_TICKS: 2, // 单次闭眼持续（tick）
  FALL_MIN_LIFT_PX: 2, // 低于此高度视为原地松手，不播放下落
  FALL_MIN_MS: 110, // 自由落体最短时长
  FALL_MAX_MS: 420, // 自由落体最长时长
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

type IdleRoutineWindow = Readonly<{
  kind: "sit" | "stroll";
  cycle_index: number;
  progress: number;
}>;

/** 计算当前空闲时长所处的轻日常动作窗口，不在动作窗口内返回 null。 */
function resolve_idle_routine_window(idle_ms: number): IdleRoutineWindow | null {
  if (idle_ms < MASCOT_TIMING.IDLE_ROUTINE_START_MS) return null;
  const elapsed = idle_ms - MASCOT_TIMING.IDLE_ROUTINE_START_MS;
  const cycle_index = Math.floor(elapsed / MASCOT_TIMING.IDLE_ROUTINE_CYCLE_MS);
  const offset_in_cycle = elapsed % MASCOT_TIMING.IDLE_ROUTINE_CYCLE_MS;
  // 每轮前段先停留常规待机，再进入轻日常动作，避免刚空闲就频繁切换。
  const active_elapsed = offset_in_cycle - MASCOT_TIMING.IDLE_ROUTINE_WARMUP_MS;
  if (active_elapsed < 0 || active_elapsed >= MASCOT_TIMING.IDLE_ROUTINE_ACTIVE_MS) return null;
  return {
    kind: cycle_index % 2 === 0 ? "sit" : "stroll",
    cycle_index,
    progress: active_elapsed / MASCOT_TIMING.IDLE_ROUTINE_ACTIVE_MS,
  };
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
  return resolve_idle_routine_window(idle_ms)?.kind ?? "idle";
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

/** 在小碎步散步窗口内输出确定性往返横移偏移，走出一段再平滑走回基准位。 */
export function resolve_stroll_offset_px(idle_ms: number): number {
  const window = resolve_idle_routine_window(idle_ms);
  if (window === null || window.kind !== "stroll") return 0;
  // 半周期正弦往返：从 0 平滑走到峰值再回到 0，避免切回待机时位置突跳。
  const wave = Math.sin(window.progress * Math.PI);
  const direction = Math.floor(window.cycle_index / 2) % 2 === 0 ? 1 : -1;
  return Math.round(direction * wave * MASCOT_TIMING.STROLL_MAX_OFFSET_PX);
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

/** 按松手时的拎起高度估算自由落体时长，低抬短促、高抬有轻快坠落感。 */
export function resolve_fall_duration_ms(lift_px: number): number {
  if (lift_px <= MASCOT_TIMING.FALL_MIN_LIFT_PX) return 0;
  const raw = Math.round(Math.sqrt(lift_px) * 24);
  return Math.max(MASCOT_TIMING.FALL_MIN_MS, Math.min(MASCOT_TIMING.FALL_MAX_MS, raw));
}

/** 可伴随气泡台词的离散姿态类别。 */
export type MascotSpeechKind = "celebrate" | "happy" | "pout" | "dizzy";

/** 当前姿态携带的一条台词词典引用。 */
export type MascotSpeech = Readonly<{
  kind: MascotSpeechKind;
  key: LocaleKey;
}>;

/** 气泡相对桌宠头顶的水平展开朝向。 */
export type MascotBubbleSide = "right" | "left";

/** 功能性小 Tip 的唯一标识。 */
export type MascotTipId = "search_model";

/** 发消息后展示的单条功能性小 Tip 快照。 */
export type MascotTip = Readonly<{
  id: MascotTipId;
  key: LocaleKey;
  route: "model";
}>;

/** 判定小 Tip 是否适用的只读环境信号。 */
export type MascotTipContext = Readonly<{
  search_model_unconfigured: boolean;
}>;

/** 桌宠头顶同一时刻仅呈现一种气泡视图。 */
export type MascotBubble = Readonly<
  | { kind: "speech"; speech_key: LocaleKey }
  | { kind: "star"; speech_key: LocaleKey | null }
  | { kind: "tip"; tip: MascotTip }
>;

/** 全部可用小 Tips 声明；后续按需追加即可自动参与发消息后的随机抽选。 */
const MASCOT_TIPS: readonly (Omit<MascotTip, "key"> & {
  keys: readonly LocaleKey[];
  match: (context: MascotTipContext) => boolean;
})[] = Object.freeze([
  Object.freeze({
    id: "search_model",
    keys: Object.freeze([
      "agent_page.mascot.tips.search_model.a",
      "agent_page.mascot.tips.search_model.b",
    ] as const),
    route: "model",
    match: (context: MascotTipContext) => context.search_model_unconfigured,
  }),
]);

// 本次应用会话内已展示过的小 Tip 集合，跨工程切换与重挂载不重复提示。
const shown_session_mascot_tips = new Set<MascotTipId>();

/** 按钳制后的 [0, 1) 随机数从非空只读列表中抽取一项。 */
function pick_random_item<T>(items: readonly T[], random: () => number): T {
  const clamped = Math.max(0, Math.min(0.999999, random()));
  return items[Math.floor(clamped * items.length)]!;
}

/** 从当前满足条件且尚未展示过的小 Tips 中随机抽取一条，并随机选一个台词版本。 */
export function pick_mascot_tip(
  context: MascotTipContext,
  shown_ids: ReadonlySet<MascotTipId>,
  random: () => number = Math.random,
): MascotTip | null {
  const candidates = MASCOT_TIPS.filter((tip) => !shown_ids.has(tip.id) && tip.match(context));
  if (candidates.length === 0) return null;
  const picked = pick_random_item(candidates, random);
  const key = pick_random_item(picked.keys, random);
  return { id: picked.id, key, route: picked.route };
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
  now: number,
): MascotSpeechKind | null {
  if (pose === "dizzy") return "dizzy";
  if (pose === "pout") return "pout";
  if (pose === "happy") {
    if (now < interaction.happy_until) return "happy";
    if (interaction.celebrating) return "celebrate";
  }
  return null;
}

/**
 * 合成当前可见的单一气泡视图：
 * 拖拽悬空期隐藏；台词生命周期严格跟随当前姿态；优先级为姿态台词 > 导出点星 > 小 Tip。
 */
export function resolve_mascot_bubble(
  options: Readonly<{
    pose: MascotPose;
    interaction: Pick<MascotInteraction, "celebrating" | "happy_until">;
    speech: MascotSpeech | null;
    show_star: boolean;
    active_tip: MascotTip | null;
    elevated: boolean;
    now: number;
  }>,
): MascotBubble | null {
  if (options.elevated) return null;
  const active_kind = resolve_active_speech_kind(options.pose, options.interaction, options.now);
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
