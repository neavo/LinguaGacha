import type { LocaleKey } from "@shared/i18n";
import type { MascotLeftRange } from "./lingua-mascot-physics";

/** 灵瓜娘桌宠节拍、超时与交互阈值常量。 */
export const MASCOT_TIMING = Object.freeze({
  TICK_MS: 100, // 活跃态 10fps 像素节拍
  SLEEP_TICK_MS: 400, // 趴睡态降频节拍，减少后台重绘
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
  LAND_BOUNCE_MS: 240, // 落地屈膝缓冲时长
  DRAG_THRESHOLD_PX: 4, // 区分点击摸头与拖拽拎起的位移阈值
  POKE_COMBO_WINDOW_MS: 3_000, // 连续摸头计入连击的时间窗
  POKE_COMBO_POUT_COUNT: 3, // 连击达到此次数后触发傲娇炸毛
  DEFAULT_X_RATIO: 0.04, // 默认停靠左侧安全比例
  BUBBLE_FLIP_X_RATIO: 0.6, // 停靠超过横轨此比例时气泡翻至左上方
  BLINK_PERIOD_TICKS: 36, // 确定性眨眼周期（tick）
  BLINK_DURATION_TICKS: 2, // 单次闭眼持续（tick）
});

/** 待机与工作共用日常节奏。动作收手与坐↔走切换统一经由 20 拍（2s）空手过渡，走动全程空手摆臂。 */
export const MASCOT_ROUTINE = Object.freeze({
  INITIAL_STAND_MS: 5_000, // 首次加载先稳稳站定再展开自主活动
  STAND_MIN_MS: 8_000, // 正常静站基准下限
  STAND_MAX_MS: 12_000, // 正常静站基准上限
  TRANSITION_TICKS: 20, // 动作收手静置与坐↔走短站过渡统一拍数（2s，小于空手最短 32 拍）
  SIT_MIN_MS: 16_000, // 坐姿基准下限
  SIT_MAX_MS: 24_000, // 坐姿基准上限
  WALK_PROBABILITY: 0.5, // 站/坐结束后抽中走动（或走完后抽中坐下）的概率
  WALK_MIN_STEP_PX: 64, // 单次最小横向步程，避免原地小幅挪动
  WALK_MAX_STEP_PX: 192, // 单次最大横向步程
  WALK_SPEED_MIN_PX_S: 24, // 散步最慢速度（px/s）
  WALK_SPEED_MAX_PX_S: 34, // 散步最快速度（px/s）
  OFFLINE_CATCHUP_MAX_MS: 90_000, // 停表恢复时的离线续演时长上限，兼顾自然演进与首帧开销
  IDLE_ACTION_MIN_CYCLES: 1, // 动作间空手缓冲最短周期数（3.2s）
  IDLE_ACTION_MAX_CYCLES: 2, // 动作间空手缓冲最长周期数（6.4s）
  PROP_ACTION_MIN_CYCLES: 2, // 单组道具动作最短完整周期数
  PROP_ACTION_MAX_CYCLES: 4, // 单组道具动作最长完整周期数
});

/** 桌宠可展示的情绪和任务姿态。 */
export const ALL_MASCOT_POSES = Object.freeze([
  "dragging",
  "dizzy",
  "pout",
  "happy",
  "celebrate",
  "attention",
  "working",
  "error",
  "sleep",
  "yawn",
  "idle",
] as const);

export type MascotPose = (typeof ALL_MASCOT_POSES)[number];

/** 常态静止时自主轮换的上半身日常动作（四组道具 + 偶尔捂嘴打哈欠）。 */
export const ALL_MASCOT_ACTIONS = Object.freeze([
  "book",
  "write",
  "tea",
  "inspect",
  "yawn",
] as const);

export type MascotAction = (typeof ALL_MASCOT_ACTIONS)[number];
export type MascotDailyAction = "idle" | MascotAction;

/** 各日常上身动作的完整循环拍数（每拍 100ms），状态推进与帧渲染共用单一事实源。 */
export const MASCOT_ACTION_PERIODS: Readonly<Record<MascotDailyAction, number>> = Object.freeze({
  idle: 32,
  book: 44,
  write: 36,
  tea: 48,
  inspect: 40,
  yawn: 52,
});

/** 当前生效的上半身日常动作状态，按自身相对拍数演满整数周期。 */
export type MascotActionState = Readonly<{
  kind: MascotDailyAction;
  phase_ticks: number; // 从本段动作开始累计的拍数
  target_ticks: number; // 本段计划演满的整周期拍数
  last_action: MascotAction | null; // 空手时记住上一个动作，避免连续抽中
}>;

export type MascotDirection = -1 | 0 | 1; // 向左、原地、向右

/** 桌宠下半身当前呈现的步态及相对帧进度。 */
export type MascotStance = Readonly<
  | { kind: "stand" }
  | { kind: "sit"; sat_ticks: number }
  | { kind: "walk"; direction: -1 | 1; walked_ticks: number }
  | { kind: "jump"; direction: MascotDirection }
>;

/** Agent 与批量任务运行态的实时外部信号。 */
type MascotSignals = Readonly<{
  agent_running: boolean; // 对话 Agent 是否正在执行或压缩
  batch_running: boolean; // 批量翻译任务是否正在运行
  attention: boolean; // 是否存在待用户决策的确认卡片
  has_error: boolean; // 会话连接是否处于恢复失败或断连态
}>;

type MascotActivity = "attention" | "error" | "working" | "idle"; // 外部实时信号归并出的最高优先级活动态

/** 下半身自主节律：以 `stand` 为中转枢纽；`stand.next` 非空时处于短过渡或等收手，保持空手。 */
export type MascotRoutine = Readonly<
  | { kind: "stand"; until: number; next: "sit" | "walk" | null }
  | { kind: "sit"; started_at: number; until: number }
  | { kind: "walk"; target_x_ratio: number; speed_px_s: number; walked_ticks: number }
>;

/** 桌宠局部交互时间窗、日常动作、自主节律与伴随台词。 */
export type MascotInteraction = Readonly<{
  celebration: LocaleKey | null; // 当前工程的庆祝台词，切换工程时按轮次恢复。
  happy_until: number; // 摸头开心截止时刻
  pout_until: number; // 连戳炸毛或轻撞截止时刻
  dizzy_until: number; // 重摔眩晕截止时刻
  error_until: number; // 出错瞬时委屈截止时刻
  landed_at: number; // 最近一次落地时刻，续走比原地站定更早结束屈膝
  last_active_at: number; // 最近一次活跃交互时刻，用于计算困倦与趴睡
  routine: MascotRoutine | null; // 当前下半身自主节律
  action: MascotActionState; // 当前上半身日常动作（空手与四组道具整周期轮换）
  work_speech_at: number; // 下一次工作偶尔反馈的计划时刻（0 表示未排期）
  work_speech_until: number; // 当前工作反馈气泡的截止时刻（0 表示未展示）
  speech: MascotSpeech | null; // 当前交互或工作台词
}>;

/** 单次摸头连击结算结果。 */
type PokeReaction = Readonly<{
  kind: "happy" | "pout"; // 本次摸头触发开心还是连击炸毛
  count: number; // 结算后剩余连击数（触发炸毛后归零）
  at: number; // 本次摸头时刻
}>;

/** 推进日常动作与步态所需的单拍快照。 */
type RoutineStepInput = Readonly<{
  pose: MascotPose;
  grounded: boolean;
  routine: MascotRoutine | null;
  action: MascotActionState;
  x_ratio: number;
  max_left: number;
  valid_ranges: readonly MascotLeftRange[];
  dt_ms: number;
  now: number;
}>;

/** 同一拍提交动作、步态和位置，跨阶期间只推进动作。 */
type RoutineStepResult = Readonly<{
  routine: MascotRoutine | null;
  action: MascotActionState;
  x_ratio: number;
}>;

/** 单拍推进工作期偶尔反馈气泡所需的输入快照。 */
type WorkSpeechStepInput = Readonly<{
  pose: MascotPose;
  batch_running: boolean;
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

/** 按均匀分布在给定范围内取值，时长由调用方取整。 */
function random_in_range(min: number, max: number, random: () => number): number {
  return min + random() * (max - min);
}

/** 在 [min, max] 闭区间内均匀抽取整数。 */
function random_int_in_range(min: number, max: number, random: () => number): number {
  return min + Math.floor(random() * (max - min + 1));
}

/** 从非空列表中抽取一项，注入的随机源遵循 `Math.random` 的取值范围。 */
function pick_random_item<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)]!;
}

/** 待机与工作态共享同一套自主日常动作与下半身慢节奏。 */
export function is_routine_pose(pose: MascotPose): pose is "idle" | "working" {
  return pose === "idle" || pose === "working";
}

/** 常态以及待决策、报错覆盖态均允许保持坐姿，避免突兀弹起。 */
function can_keep_sit(pose: MascotPose): boolean {
  return is_routine_pose(pose) || pose === "attention" || pose === "error";
}

/** 断连时任务仍可能显示运行中，优先显示待决策和错误反馈。 */
export function resolve_mascot_activity(signals: MascotSignals): MascotActivity {
  if (signals.attention) return "attention";
  if (signals.has_error) return "error";
  if (signals.batch_running || signals.agent_running) return "working";
  return "idle";
}

/** 按固定优先级裁决当前姿态；摸头、拎起等短暂交互仅覆盖显示，不重置日常动作。 */
export function resolve_mascot_pose(
  activity: MascotActivity,
  interaction: MascotInteraction,
  now: number,
  options: Readonly<{ dragging?: boolean }> = {},
): MascotPose {
  if (options.dragging) return "dragging";
  if (now < interaction.dizzy_until) return "dizzy";
  if (now < interaction.pout_until) return "pout";
  if (now < interaction.happy_until) return "happy";
  if (activity !== "idle") return activity;
  if (now < interaction.error_until) return "error";
  if (interaction.celebration !== null) return "celebrate";

  const idle_ms = now - interaction.last_active_at;
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_SLEEP_MS) return "sleep";
  if (idle_ms >= MASCOT_TIMING.IDLE_TO_YAWN_MS) return "yawn";
  return "idle";
}

/** 仅跨阶时传入起跳方向，原地地形变化为 0。坐姿和走动均携带各自相对进度。 */
export function resolve_mascot_stance(
  pose: MascotPose,
  routine: MascotRoutine | null,
  x_ratio: number,
  now: number,
  hop_direction: MascotDirection | null = null,
): MascotStance {
  if (hop_direction !== null && pose !== "dragging" && pose !== "sleep") {
    return { kind: "jump", direction: hop_direction };
  }
  if (routine?.kind === "sit" && can_keep_sit(pose)) {
    return {
      kind: "sit",
      sat_ticks: Math.max(0, Math.floor((now - routine.started_at) / MASCOT_TIMING.TICK_MS)),
    };
  }
  if (routine?.kind === "walk" && is_routine_pose(pose) && routine.target_x_ratio !== x_ratio) {
    return {
      kind: "walk",
      direction: routine.target_x_ratio > x_ratio ? 1 : -1,
      walked_ticks: routine.walked_ticks,
    };
  }
  return { kind: "stand" };
}

/** 空手是两段动作之间的缓冲，记住上一项动作以免连续重复。 */
function create_idle_action(last_action: MascotAction | null, cycles: number): MascotActionState {
  return {
    kind: "idle",
    phase_ticks: 0,
    target_ticks: cycles * MASCOT_ACTION_PERIODS.idle,
    last_action,
  };
}

/** 仅在静止常态下按整周期轮换动作；走动或短站过渡期间保持空手不新开动作。 */
function step_mascot_action(
  current: MascotActionState,
  hold_idle: boolean,
  random: () => number,
): MascotActionState {
  const phase_ticks = current.phase_ticks + 1;
  if (
    phase_ticks < current.target_ticks ||
    phase_ticks % MASCOT_ACTION_PERIODS[current.kind] !== 0
  ) {
    return { ...current, phase_ticks };
  }
  if (current.kind !== "idle") {
    return create_idle_action(
      current.kind,
      random_int_in_range(
        MASCOT_ROUTINE.IDLE_ACTION_MIN_CYCLES,
        MASCOT_ROUTINE.IDLE_ACTION_MAX_CYCLES,
        random,
      ),
    );
  }
  if (hold_idle) return { ...current, phase_ticks };
  const candidates = ALL_MASCOT_ACTIONS.filter((action) => action !== current.last_action);
  const kind = pick_random_item(candidates, random);
  const cycles =
    kind === "yawn"
      ? 1 // 日常打哈欠只演一遍，避免连续打哈欠像嗜睡
      : random_int_in_range(
          MASCOT_ROUTINE.PROP_ACTION_MIN_CYCLES,
          MASCOT_ROUTINE.PROP_ACTION_MAX_CYCLES,
          random,
        );
  return {
    kind,
    phase_ticks: 0,
    target_ticks: cycles * MASCOT_ACTION_PERIODS[kind],
    last_action: kind,
  };
}

/** 打盹态降频以减少后台重绘，其余活跃态保持 10fps 像素节拍。 */
export function resolve_tick_interval(pose: MascotPose): number {
  return pose === "sleep" ? MASCOT_TIMING.SLEEP_TICK_MS : MASCOT_TIMING.TICK_MS;
}

/** 短时间内连续摸头累计至阈值后触发傲娇炸毛并清零连击，单点零延迟触发开心。 */
function resolve_poke_reaction(prev_count: number, prev_at: number, now: number): PokeReaction {
  const within_window = prev_count > 0 && now - prev_at <= MASCOT_TIMING.POKE_COMBO_WINDOW_MS;
  const next_count = within_window ? prev_count + 1 : 1;
  if (next_count >= MASCOT_TIMING.POKE_COMBO_POUT_COUNT) {
    return { kind: "pout", count: 0, at: now };
  }
  return { kind: "happy", count: next_count, at: now };
}

/** 按可走距离抽取目标，窄缝和靠墙的一侧不会额外分走概率。 */
function pick_walk_target_x_ratio(
  { x_ratio, max_left, valid_ranges }: RoutineStepInput,
  random: () => number,
): number | null {
  const x = x_ratio * max_left;
  const { WALK_MIN_STEP_PX: near, WALK_MAX_STEP_PX: far } = MASCOT_ROUTINE;
  const segments: MascotLeftRange[] = [];
  let total = 0;
  // 分别裁出左右两侧步程内的合法落点。
  for (const [start, end] of [
    [x - far, x - near],
    [x + near, x + far],
  ] as const) {
    for (const range of valid_ranges) {
      const min = Math.max(start, range.min);
      const max = Math.min(end, range.max);
      if (max <= min) continue;
      segments.push({ min, max });
      total += max - min;
    }
  }
  if (!total) return null;

  let offset = random() * total;
  for (const { min, max } of segments) {
    if (offset <= max - min) return (min + offset) / max_left;
    offset -= max - min;
  }
  return null;
}

/** 创建正常静站，或在坐↔走之间插入 20 拍（2s）空手短站过渡。 */
function create_routine_stand(
  now: number,
  random: () => number,
  next: "sit" | "walk" | null = null,
): MascotRoutine {
  const duration =
    next !== null
      ? MASCOT_ROUTINE.TRANSITION_TICKS * MASCOT_TIMING.TICK_MS
      : Math.round(
          random_in_range(MASCOT_ROUTINE.STAND_MIN_MS, MASCOT_ROUTINE.STAND_MAX_MS, random),
        );
  return { kind: "stand", until: now + duration, next };
}

/** 仅当空手且已静置满统一过渡拍数时，才允许坐下、起身或起步，避免收手瞬间突兀换姿势。 */
function is_hands_settled(action: MascotActionState): boolean {
  return action.kind === "idle" && action.phase_ticks >= MASCOT_ROUTINE.TRANSITION_TICKS;
}

/** 待决策或报错覆盖时温和收步为静站，保留已有的坐姿不弹起。 */
export function settle_routine_walk(
  routine: MascotRoutine | null,
  now: number,
): MascotRoutine | null {
  return routine?.kind === "walk" ? create_routine_stand(now, Math.random) : routine;
}

/** 落到目标或越过目标时收步。继续漫步时，空中位移不计入地面步拍。 */
export function resume_mascot_routine(
  routine: MascotRoutine | null,
  landed_ratio: number,
  direction: MascotDirection,
  now: number,
): MascotRoutine | null {
  if (
    routine?.kind !== "walk" ||
    direction === 0 ||
    (routine.target_x_ratio - landed_ratio) * direction > 0
  ) {
    return routine;
  }
  return create_routine_stand(now, Math.random);
}

/** 站立到期后仅在空手静置满过渡拍数时坐下或迈步，否则记住去向等待收手稳住。 */
function leave_stand(
  routine: Extract<MascotRoutine, { kind: "stand" }>,
  action: MascotActionState,
  input: RoutineStepInput,
  random: () => number,
): MascotRoutine {
  const { now } = input;
  // 等待期间反复抽签会扭曲坐/走概率分布。
  const next = routine.next ?? (random() < MASCOT_ROUTINE.WALK_PROBABILITY ? "walk" : "sit");
  if (!is_hands_settled(action)) {
    return routine.next === null ? { ...routine, next } : routine;
  }
  if (next === "walk") {
    const target_x_ratio = pick_walk_target_x_ratio(input, random);
    if (target_x_ratio !== null) {
      const speed_px_s = random_in_range(
        MASCOT_ROUTINE.WALK_SPEED_MIN_PX_S,
        MASCOT_ROUTINE.WALK_SPEED_MAX_PX_S,
        random,
      );
      return { kind: "walk", target_x_ratio, speed_px_s, walked_ticks: 0 };
    }
  }
  const duration = random_in_range(MASCOT_ROUTINE.SIT_MIN_MS, MASCOT_ROUTINE.SIT_MAX_MS, random);
  return { kind: "sit", started_at: now, until: now + Math.round(duration) };
}

/** 先推进上身，再用这一拍显示的动作判断能否迈步、坐下或起身。 */
export function step_mascot_routine(
  input: RoutineStepInput,
  random: () => number = Math.random,
): RoutineStepResult {
  const { pose, routine, max_left, now, x_ratio } = input;
  if (pose === "sleep") {
    const action = create_idle_action(
      input.action.last_action,
      MASCOT_ROUTINE.IDLE_ACTION_MIN_CYCLES,
    );
    return { action, routine: null, x_ratio };
  }
  if (!is_routine_pose(pose)) {
    return { action: input.action, routine: pose === "yawn" ? null : routine, x_ratio };
  }

  // 走动与短站过渡期保持空手，避免盖住摆臂或拖长过渡。
  const hold_idle =
    routine?.kind === "walk" || (routine?.kind === "stand" && routine.next !== null);
  const action = step_mascot_action(input.action, hold_idle, random);
  if (!input.grounded) return { action, routine, x_ratio };
  if (routine === null) return { action, routine: create_routine_stand(now, random), x_ratio };

  if (routine.kind === "walk") {
    if (max_left <= 0) return { action, routine: create_routine_stand(now, random), x_ratio };
    // 每次最多走两拍，防止切回页面或主线程卡顿后瞬移。
    const clamped_dt_ms = Math.min(MASCOT_TIMING.TICK_MS * 2, input.dt_ms);
    const delta_px = (routine.target_x_ratio - x_ratio) * max_left;
    const step_px = routine.speed_px_s * (clamped_dt_ms / 1_000);
    if (Math.abs(delta_px) <= step_px) {
      // 走完后决定正常静站，或经短站过渡再坐下。
      const next = random() < MASCOT_ROUTINE.WALK_PROBABILITY ? "sit" : null;
      return {
        action,
        routine: create_routine_stand(now, random, next),
        x_ratio: routine.target_x_ratio,
      };
    }
    const next_x_ratio = x_ratio + (Math.sign(delta_px) * step_px) / max_left;
    return {
      action,
      routine: { ...routine, walked_ticks: routine.walked_ticks + 1 },
      x_ratio: next_x_ratio,
    };
  }

  if (now < routine.until) return { action, routine, x_ratio };
  if (routine.kind === "sit") {
    if (!is_hands_settled(action)) return { action, routine, x_ratio };
    // 坐够后一半正常起身静站，一半经 20 拍短站过渡再散步。
    const next = random() < MASCOT_ROUTINE.WALK_PROBABILITY ? "walk" : null;
    return { action, routine: create_routine_stand(now, random, next), x_ratio };
  }

  return { action, routine: leave_stand(routine, action, input, random), x_ratio };
}

/** 补算离屏期间的完整节拍；趴睡或持续庆祝后停止推进，工作气泡与物理动画留给前台。 */
export function catch_up_mascot_routine(
  snapshot: MascotRuntimeSnapshot,
  now: number,
  rail: Pick<RoutineStepInput, "max_left" | "valid_ranges">,
): MascotRuntimeSnapshot {
  const { interaction, activity, last_stepped_at } = snapshot;
  const { TICK_MS } = MASCOT_TIMING;
  // 长时间离屏只模拟最近一段，绝对时间仍用于判断动作到期和入睡。
  const elapsed = Math.min(now - last_stepped_at, MASCOT_ROUTINE.OFFLINE_CATCHUP_MAX_MS);
  const steps = Math.floor(elapsed / TICK_MS);
  if (steps < 1) return snapshot;

  let { routine, action } = interaction;
  let { tick, x_ratio } = snapshot;
  for (let remaining = steps - 1; remaining >= 0; remaining--) {
    const at = now - remaining * TICK_MS;
    const pose = resolve_mascot_pose(activity, interaction, at);
    ({ routine, action, x_ratio } = step_mascot_routine({
      pose,
      grounded: true,
      routine,
      action,
      x_ratio,
      max_left: rail.max_left,
      valid_ranges: rail.valid_ranges,
      dt_ms: TICK_MS,
      now: at,
    }));
    tick++;
    if (pose === "sleep" || pose === "celebrate") break; // 趴睡和庆祝态不再推进日常动作与步态
  }

  return {
    ...snapshot,
    tick,
    now,
    last_stepped_at: now,
    x_ratio,
    interaction: { ...interaction, routine, action },
  };
}

/** 推进长任务期的偶尔工作反馈排期：离开工作态立即清零，按是否批量任务区分台词池。 */
export function step_work_speech(
  input: WorkSpeechStepInput,
  random: () => number = Math.random,
): WorkSpeechStepResult {
  const { pose, batch_running, work_speech_at, work_speech_until, blocked, now } = input;
  if (pose !== "working") {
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
      trigger_kind: batch_running ? "batch_working" : "working",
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

/** 可伴随气泡台词的离散场景类别。 */
type MascotSpeechKind =
  | "celebrate"
  | "happy"
  | "pout"
  | "bump"
  | "dizzy"
  | "working"
  | "batch_working";

/** 当前姿态携带的一条台词词典引用。 */
type MascotSpeech = Readonly<{
  kind: MascotSpeechKind; // 触发台词的业务场景
  key: LocaleKey; // 对应词典文案键
}>;

/** 气泡相对桌宠头顶的水平展开朝向。 */
type MascotBubbleSide = "right" | "left";

/** 全部功能性小 Tip 标识。 */
const ALL_MASCOT_TIP_IDS = Object.freeze(["search_model", "media_model"] as const);

/** 功能性小 Tip 的唯一标识。 */
export type MascotTipId = (typeof ALL_MASCOT_TIP_IDS)[number];

/** 发消息后展示的单条功能性小 Tip 快照。 */
type MascotTip = Readonly<{
  id: MascotTipId; // 小 Tip 唯一标识，用于会话去重与悬停匹配
  key: LocaleKey; // 对应词典文案键
}>;

/** 各功能性小 Tip 是否适用的只读环境信号。 */
export type MascotTipContext = Readonly<Record<MascotTipId, boolean>>;

/** 桌宠头顶同一时刻仅呈现一种气泡视图。 */
type MascotBubble = Readonly<
  | { kind: "speech"; speech_key: LocaleKey }
  | { kind: "star"; speech_key: LocaleKey }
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

/** 从当前满足条件且尚未展示过的小 Tips 中随机抽取一条，并随机选一个台词版本。 */
function pick_mascot_tip(
  context: MascotTipContext,
  shown_ids: ReadonlySet<MascotTipId>,
  random: () => number,
): MascotTip | null {
  const candidates = ALL_MASCOT_TIP_IDS.filter((id) => !shown_ids.has(id) && context[id]);
  if (candidates.length === 0) return null;
  const id = pick_random_item(candidates, random);
  return { id, key: pick_random_item(MASCOT_TIP_KEYS[id], random) };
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
function pick_mascot_speech_key(
  kind: MascotSpeechKind,
  last_key: LocaleKey | null,
  random: () => number,
): LocaleKey {
  const pool = MASCOT_SPEECH_KEYS[kind];
  const candidates =
    pool.length > 1 && last_key !== null ? pool.filter((key) => key !== last_key) : pool;
  return pick_random_item(candidates, random);
}

/** 拖拽和抛掷时隐藏气泡。其余时间依次展示庆祝（含点星）、交互台词、提示和工作反馈。 */
export function resolve_mascot_bubble(
  options: Readonly<{
    pose: MascotPose;
    interaction: Pick<MascotInteraction, "celebration" | "work_speech_until" | "speech">;
    show_star: boolean;
    active_tip: MascotTip | null;
    now: number;
  }>,
): MascotBubble | null {
  const { pose, interaction, show_star, active_tip, now } = options;
  if (pose === "dragging") return null;
  const { speech, celebration, work_speech_until } = interaction;
  if (pose === "celebrate" && celebration !== null) {
    return { kind: show_star ? "star" : "speech", speech_key: celebration };
  }
  // 轻撞和连戳共用炸毛表情，工作台词须等提示气泡让位。
  if (
    speech &&
    pose !== "working" &&
    (speech.kind === pose || (pose === "pout" && speech.kind === "bump"))
  ) {
    return { kind: "speech", speech_key: speech.key };
  }
  if (active_tip !== null) {
    return { kind: "tip", tip: active_tip };
  }
  if (
    pose === "working" &&
    now < work_speech_until &&
    (speech?.kind === "working" || speech?.kind === "batch_working")
  ) {
    return { kind: "speech", speech_key: speech.key };
  }
  return null;
}

/** 靠近横轨右侧时翻至左上方展开，避免气泡越出阅读栏右界。 */
export function resolve_bubble_side(effective_left: number, max_left: number): MascotBubbleSide {
  return max_left > 0 && effective_left / max_left > MASCOT_TIMING.BUBBLE_FLIP_X_RATIO
    ? "left"
    : "right";
}

/** 桌宠时钟、横向停靠位、瞬时交互与小 Tip 的跨工程共享不可变快照。 */
export type MascotRuntimeSnapshot = Readonly<{
  activity: MascotActivity; // 跨工程识别从忙碌转为空闲的时刻
  last_stepped_at: number; // 只随日常节拍更新，临时气泡到期不能截短离屏时长
  tick: number; // 递增动画节拍
  now: number; // 与最近一次更新对齐的逻辑时钟，供纯渲染函数使用
  x_ratio: number; // 横轨归一化停靠比例 [0, 1]
  interaction: MascotInteraction; // 交互时间窗、日常动作、自主节律与台词
  active_tip: MascotTip | null; // 当前挂出的功能性小 Tip
}>;

/**
 * 主窗口应用会话内唯一一只灵瓜娘的共享状态。
 * 本体位置、节律、瞬时情绪与小 Tip 跨工程延续；各工程的庆祝态则按轮次身份独立隔离，仅由用户交互消掉。
 */
type MascotSessionState = {
  runtime: MascotRuntimeSnapshot | null; // 单一事实源运行时快照，惰性初始化
  poke_combo: { count: number; at: number }; // 跨工程共享的摸头连击窗口状态
  last_speech_key: Partial<Record<MascotSpeechKind, LocaleKey>>; // 各场景最近台词，避免连续复读
  round_celebrations: Map<string, LocaleKey | null>; // 按成功轮次保留台词和清除记录。
  shown_tips: Set<MascotTipId>; // 本次应用会话已展示过的小 Tip 集合
  tip_remaining_ms: number; // 当前小 Tip 剩余停留时长，跨工程续接倒计时
  listeners: Set<() => void>; // 订阅快照变更的组件监听集
};

const mascot_session: MascotSessionState = {
  runtime: null,
  poke_combo: { count: 0, at: 0 },
  last_speech_key: {},
  round_celebrations: new Map<string, LocaleKey | null>(),
  shown_tips: new Set<MascotTipId>(),
  tip_remaining_ms: MASCOT_TIMING.TIP_DURATION_MS,
  listeners: new Set<() => void>(),
};

/** 订阅灵瓜娘会话快照变化，供 useSyncExternalStore 直接接入单一事实源。 */
export function subscribe_mascot_session(listener: () => void): () => void {
  mascot_session.listeners.add(listener);
  return () => {
    mascot_session.listeners.delete(listener);
  };
}

/** 读取当前应用会话中的灵瓜娘快照；首次读取时按初始停靠比例惰性创建并保持引用稳定。 */
export function read_mascot_session_runtime(
  read_initial_x_ratio: () => number,
): MascotRuntimeSnapshot {
  if (mascot_session.runtime === null) {
    const initial_now = Date.now();
    mascot_session.runtime = {
      activity: "idle",
      last_stepped_at: initial_now,
      tick: 0,
      now: initial_now,
      x_ratio: clamp_x_ratio(read_initial_x_ratio()),
      interaction: {
        celebration: null,
        happy_until: 0,
        pout_until: 0,
        dizzy_until: 0,
        error_until: 0,
        landed_at: 0,
        last_active_at: initial_now,
        // 首次加载先空手稳站 5s，待首段活动（坐下或散步）展开后再切入道具。
        routine: {
          kind: "stand",
          until: initial_now + MASCOT_ROUTINE.INITIAL_STAND_MS,
          next: null,
        },
        action: create_idle_action(null, MASCOT_ROUTINE.IDLE_ACTION_MAX_CYCLES),
        work_speech_at: 0,
        work_speech_until: 0,
        speech: null,
      },
      active_tip: null,
    };
  }
  return mascot_session.runtime;
}

/** 应用会话快照的唯一写入口：以纯函数更新快照并在引用变化时通知订阅者。 */
export function update_mascot_session_runtime(
  updater: (current: MascotRuntimeSnapshot) => MascotRuntimeSnapshot,
): void {
  const current = mascot_session.runtime;
  if (current === null) return;
  const next = updater(current);
  if (next === current) return;
  mascot_session.runtime = next;
  for (const listener of mascot_session.listeners) {
    listener();
  }
}

/** 结算一次会话级摸头连击，跨工程连续戳头也能累计触发炸毛。 */
export function commit_session_poke(now: number): PokeReaction {
  const reaction = resolve_poke_reaction(
    mascot_session.poke_combo.count,
    mascot_session.poke_combo.at,
    now,
  );
  mascot_session.poke_combo = { count: reaction.count, at: reaction.at };
  return reaction;
}

/** 在会话级防复读约束下抽取一条台词。 */
export function pick_session_speech(
  kind: MascotSpeechKind,
  random: () => number = Math.random,
): MascotSpeech {
  const key = pick_mascot_speech_key(kind, mascot_session.last_speech_key[kind] ?? null, random);
  mascot_session.last_speech_key[kind] = key;
  return { kind, key };
}

/** 在当前应用会话中认领一条尚未展示的小 Tip，抽完即止，并重置展示剩余时长。 */
export function claim_session_mascot_tip(
  context: MascotTipContext,
  random: () => number = Math.random,
): MascotTip | null {
  const picked = pick_mascot_tip(context, mascot_session.shown_tips, random);
  if (picked !== null) {
    mascot_session.shown_tips.add(picked.id);
    mascot_session.tip_remaining_ms = MASCOT_TIMING.TIP_DURATION_MS;
  }
  return picked;
}

/** 读取当前展示中小 Tip 的剩余停留毫秒数。 */
export function read_session_tip_remaining_ms(): number {
  return mascot_session.tip_remaining_ms;
}

/** 更新小 Tip 的剩余停留毫秒数，供跨工程重挂继续倒计时。 */
export function write_session_tip_remaining_ms(remaining_ms: number): void {
  mascot_session.tip_remaining_ms = Math.max(0, remaining_ms);
}

/** 同一轮次复用原台词。交互后保留 `null`，避免切回工程时重新抽取。 */
export function session_celebration(round_id: string | null): LocaleKey | null {
  if (round_id === null) return null;
  const previous = mascot_session.round_celebrations.get(round_id);
  if (previous !== undefined) return previous;
  const speech = pick_session_speech("celebrate").key;
  mascot_session.round_celebrations.set(round_id, speech);
  return speech;
}

/** 将指定轮次的庆祝态标为已由用户交互消掉，后续切回工程或页面不再复现。 */
export function dismiss_session_celebration(round_id: string | null): void {
  if (round_id === null) return;
  mascot_session.round_celebrations.set(round_id, null);
}

/** 重置模块级灵瓜娘会话态（不主动通知旧监听者，避免卸载前误重读旧存储），供单元测试隔离用例。 */
export function reset_mascot_session_for_tests(): void {
  mascot_session.runtime = null;
  mascot_session.poke_combo = { count: 0, at: 0 };
  mascot_session.last_speech_key = {};
  mascot_session.round_celebrations.clear();
  mascot_session.shown_tips.clear();
  mascot_session.tip_remaining_ms = MASCOT_TIMING.TIP_DURATION_MS;
}
