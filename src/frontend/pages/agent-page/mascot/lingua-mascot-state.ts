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
  WORK_ACTION_MIN_MS: 8_000, // 单组工作上身动作的最短持续时长
  WORK_ACTION_MAX_MS: 16_000, // 单组工作上身动作的最长持续时长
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
type MascotRoutineMode = "idle" | "working";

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

/** 全部 10 种离散状态/情绪姿态（按 resolve_mascot_pose 优先级从高到低排列）。 */
export const ALL_MASCOT_POSES = Object.freeze([
  "dragging",
  "dizzy",
  "pout",
  "happy",
  "attention",
  "working",
  "error",
  "sleep",
  "yawn",
  "idle",
] as const);

export type MascotPose = (typeof ALL_MASCOT_POSES)[number];

/** 任务执行期间随机轮换的上半身工作动作，与下半身姿势正交组合。 */
export const ALL_MASCOT_WORK_ACTIONS = Object.freeze(["book", "write", "tea", "inspect"] as const);

export type MascotWorkAction = (typeof ALL_MASCOT_WORK_ACTIONS)[number];

/** 当前生效的一组工作动作与截止时刻。 */
type MascotWorkActionState = Readonly<{
  kind: MascotWorkAction; // 当前随机选中的工作动作类型
  until: number; // 当前动作到期切换时刻（ms）
}>;

/** 地面与自主跨阶对应的下半身姿势，与 pose 正交组合。 */
export const ALL_MASCOT_STANCES = Object.freeze(["stand", "sit", "walk", "jump"] as const);

export type MascotStance = (typeof ALL_MASCOT_STANCES)[number];

/** 来自视口拖拽、Agent 与批量任务运行态的实时外部信号。 */
export type MascotSignals = Readonly<{
  dragging: boolean; // 用户当前是否正在拖拽或抛掷悬空
  agent_running: boolean; // 对话 Agent 是否正在执行或压缩
  batch_running: boolean; // 批量翻译任务是否正在运行
  attention: boolean; // 是否存在待用户决策的确认卡片
  has_error: boolean; // 会话连接是否处于恢复失败或断连态
}>;

/** 自主节律阶段的瞬时活动：原位停顿、坐边晃脚或迈向新落脚点（绑定归属模式防止跨态串用）。 */
type MascotRoutine = Readonly<
  | { mode: MascotRoutineMode; kind: "rest"; until: number }
  | { mode: MascotRoutineMode; kind: "sit"; until: number }
  | { mode: MascotRoutineMode; kind: "stroll"; target_x_ratio: number; speed_px_s: number }
>;

/** 桌宠局部交互时间窗、工作动作、自主节律与伴随台词。 */
export type MascotInteraction = Readonly<{
  celebrating: boolean; // 任务或导出成功后的持久开心态
  happy_until: number; // 摸头开心截止时刻
  pout_until: number; // 连戳炸毛或轻撞截止时刻
  dizzy_until: number; // 重摔眩晕截止时刻
  error_until: number; // 出错瞬时委屈截止时刻
  land_until: number; // 落地压扁回弹截止时刻
  last_active_at: number; // 最近一次活跃交互时刻，用于计算困倦与自主漫步
  routine: MascotRoutine | null; // 当前自主节律，被高优先级姿态打断时清空
  work_action: MascotWorkActionState | null; // 工作态当前随机选中的上半身动作
  work_speech_at: number; // 下一次工作偶尔反馈的计划时刻（0 表示未排期）
  work_speech_until: number; // 当前工作反馈气泡的截止时刻（0 表示未展示）
  speech: MascotSpeech | null; // 当前交互、庆祝或工作冒泡携带的台词引用
}>;

/** 传入像素绘制层的单帧快照。 */
export type MascotFrame = Readonly<{
  pose: MascotPose; // 当前离散状态/情绪姿态
  stance: MascotStance; // 当前下半身站/坐/走/跳姿势
  work_action: MascotWorkAction | null; // working 态下的随机上半身动作
  tick: number; // 递增动画拍数
  blink: boolean; // 当前拍是否叠加眨眼层
  bouncing: boolean; // 当前是否处于落地压扁回弹期
}>;

/** 单次摸头连击结算结果。 */
type PokeReaction = Readonly<{
  kind: "happy" | "pout"; // 本次摸头触发开心还是连击炸毛
  count: number; // 结算后剩余连击数（触发炸毛后归零）
  at: number; // 本次摸头时刻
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

/** 将外部或测试注入的随机数钳制到 [0, 1) 合法区间。 */
function clamp_unit_random(random: () => number): number {
  return Math.max(0, Math.min(0.999999, random()));
}

/** 按均匀分布生成 [min, max] 区间内的随机数值。 */
function random_in_range(min: number, max: number, random: () => number): number {
  return min + clamp_unit_random(random) * (max - min);
}

/** 按钳制后的 [0, 1) 随机数从非空只读列表中抽取一项。 */
function pick_random_item<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(clamp_unit_random(random) * items.length)]!;
}

/** 按固定优先级将运行态与局部交互映射为单一离散状态姿态。 */
export function resolve_mascot_pose(
  signals: MascotSignals,
  interaction: MascotInteraction,
  now: number,
): MascotPose {
  if (signals.dragging) return "dragging";
  if (now < interaction.dizzy_until) return "dizzy";
  if (now < interaction.pout_until) return "pout";
  if (now < interaction.happy_until) return "happy";
  if (signals.attention) return "attention";
  if (signals.batch_running || signals.agent_running) return "working";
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
  if (pose === "working") return "working";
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
  const expected_mode: MascotRoutineMode | null =
    pose === "working" ? "working" : pose === "idle" ? "idle" : null;
  if (expected_mode === null || routine.mode !== expected_mode) return "stand";
  if (routine.kind === "sit") return "sit";
  if (routine.kind === "stroll") return "walk";
  return "stand";
}

/** 推进工作态的上半身动作轮换：离开任务工作态清空，到期时随机切换为不同于当前的动作。 */
export function step_work_action(
  working: boolean,
  current: MascotWorkActionState | null,
  now: number,
  random: () => number = Math.random,
): MascotWorkActionState | null {
  if (!working) return null;
  if (current !== null && now < current.until) return current;
  const candidates =
    current !== null
      ? ALL_MASCOT_WORK_ACTIONS.filter((kind) => kind !== current.kind)
      : ALL_MASCOT_WORK_ACTIONS;
  const kind = pick_random_item(candidates, random);
  const duration = Math.round(
    random_in_range(MASCOT_TIMING.WORK_ACTION_MIN_MS, MASCOT_TIMING.WORK_ACTION_MAX_MS, random),
  );
  return { kind, until: now + duration };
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
function resolve_poke_reaction(prev_count: number, prev_at: number, now: number): PokeReaction {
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

/** 解析交互与庆祝等高优先级姿态当前应生效的台词类别。 */
function resolve_priority_speech_kind(
  pose: MascotPose,
  interaction: Pick<MascotInteraction, "celebrating" | "happy_until" | "speech">,
  now: number,
): MascotSpeechKind | null {
  if (pose === "dizzy") return "dizzy";
  // 轻撞未晕复用 pout 姿态与时间窗，按触发来源区分炸毛与「哎呀」台词。
  if (pose === "pout") return interaction.speech?.kind === "bump" ? "bump" : "pout";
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
    interaction: Pick<
      MascotInteraction,
      "celebrating" | "happy_until" | "work_speech_until" | "speech"
    >;
    show_star: boolean;
    active_tip: MascotTip | null;
    now: number;
  }>,
): MascotBubble | null {
  if (options.pose === "dragging") return null;
  const { speech } = options.interaction;
  const priority_kind = resolve_priority_speech_kind(
    options.pose,
    options.interaction,
    options.now,
  );
  const priority_speech = priority_kind !== null && speech?.kind === priority_kind ? speech : null;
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
    options.pose === "working" &&
    options.now < options.interaction.work_speech_until &&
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
  tick: number; // 递增动画节拍
  now: number; // 与最近一次更新对齐的逻辑时钟，供纯渲染函数使用
  x_ratio: number; // 横轨归一化停靠比例 [0, 1]
  interaction: MascotInteraction; // 交互时间窗、工作动作、自主节律与台词
  active_tip: MascotTip | null; // 当前挂出的功能性小 Tip
}>;

/**
 * 主窗口应用会话内唯一一只灵瓜娘的共享状态。
 * 切换工程、切换全局页或重置对话卸载工作区 DOM 时，由此承接位置、节律、情绪与小 Tip 连续性。
 */
type MascotSessionState = {
  runtime: MascotRuntimeSnapshot | null; // 单一事实源运行时快照，惰性初始化
  poke_combo: { count: number; at: number }; // 跨工程共享的摸头连击窗口状态
  last_speech_key: Partial<Record<MascotSpeechKind, LocaleKey>>; // 各场景最近台词，避免连续复读
  shown_tips: Set<MascotTipId>; // 本次应用会话已展示过的小 Tip 集合
  tip_remaining_ms: number; // 当前小 Tip 剩余停留时长，跨工程续接倒计时
  listeners: Set<() => void>; // 订阅快照变更的组件监听集
};

const mascot_session: MascotSessionState = {
  runtime: null,
  poke_combo: { count: 0, at: 0 },
  last_speech_key: {},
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
      tick: 0,
      now: initial_now,
      x_ratio: clamp_x_ratio(read_initial_x_ratio()),
      interaction: {
        celebrating: false,
        happy_until: 0,
        pout_until: 0,
        dizzy_until: 0,
        error_until: 0,
        land_until: 0,
        last_active_at: initial_now,
        routine: null,
        work_action: null,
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

/** 重置模块级灵瓜娘会话态（不主动通知旧监听者，避免卸载前误重读旧存储），供单元测试隔离用例。 */
export function reset_mascot_session_for_tests(): void {
  mascot_session.runtime = null;
  mascot_session.poke_combo = { count: 0, at: 0 };
  mascot_session.last_speech_key = {};
  mascot_session.shown_tips.clear();
  mascot_session.tip_remaining_ms = MASCOT_TIMING.TIP_DURATION_MS;
}
