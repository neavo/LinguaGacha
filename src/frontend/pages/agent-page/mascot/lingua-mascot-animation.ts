import {
  ARMS,
  BLUSH,
  BOOK,
  BOW,
  CURL,
  EYES,
  FEET,
  HEAD,
  INSPECT,
  LOCKS,
  MOUTH,
  PONYTAIL,
  SEAT_SHADOW,
  SEATED_UNIFORM,
  SHADOW,
  SIGNS,
  SITTING_FEET,
  SLEEP_UNIFORM,
  SMALL_SHADOW,
  STEPS,
  TAIL_END,
  TEA,
  TILTED_BLUSH,
  UNIFORM,
  WRITE,
  type SpriteLayer,
} from "./lingua-mascot-art";
import {
  is_routine_pose,
  MASCOT_ACTION_PERIODS,
  MASCOT_TIMING,
  type MascotAction,
  type MascotPose,
  type MascotRuntimeSnapshot,
  type MascotStance,
} from "./lingua-mascot-state";

/** 像素帧直接使用具体动作，常态下已解析为 `idle` 或具体日常动作。 */
export type MascotFrame = Readonly<{
  action: Exclude<MascotPose, "working"> | MascotAction;
  stance: MascotStance;
  tick: number; // 日常动作与单次动作均从自身起拍计数，避免全局节拍抽空或跳帧
  blink: boolean;
  bouncing: boolean;
}>;

const WALK_FRAME_TICKS = 2; // 每两拍（200ms）均匀切一帧步态，四帧完整循环 800ms。
const HAIR = {
  period: MASCOT_ACTION_PERIODS.idle,
  swing: 20,
  settle: 29,
  breathe: 19,
  straighten: 26,
} as const;
const SHAKE_PERIOD = 4; // 炸毛时快速晃动。
const SWAY_PERIOD = 8; // 悬空摆腿与茶杯热气的往返周期。
const DIZZY_BREATH_PERIOD = 12; // 摔趴眩晕时的缓慢喘气周期（1.2s）。
const DIZZY_STAR_STEP_TICKS = 3; // 头顶金星每 300ms 绕圈走一格。
const DIZZY_STAR_ORBIT = [
  [0, 5],
  [1, 4],
  [0, 4],
  [-1, 5],
] as const; // 相对趴地脑袋顶部的金星绕圈偏移。
const TEAR = { period: 20, drop: 12 } as const;
const SWING = {
  period: 48, // 从坐下时起算，换道具时不重置晃脚节拍。
  left: 15,
  rest: 19,
  right: 21,
  stop: 25,
} as const;
const WAIT = { straighten: 26, period: 40 } as const;
const NAP_PERIOD = 6; // 趴睡时每拍 400ms。
// 每个道具循环按拍标出道具和视线同步变化的时间点，周期与状态层共用。
const READ = {
  center: 9,
  right: 18,
  lift: 26,
  turn: 29,
  settle: 31,
  look_up: 34,
  period: MASCOT_ACTION_PERIODS.book,
} as const;
const NOTE = { stroke: 3, strokes: 4, pause: 28, period: MASCOT_ACTION_PERIODS.write } as const;
const DRINK = {
  lift: 15,
  sip: 17,
  lower: 29,
  smile: 31,
  rest: 40,
  period: MASCOT_ACTION_PERIODS.tea,
} as const;
const SCAN = {
  inward: 8,
  focus: 12,
  outward: 28,
  rest: 32,
  period: MASCOT_ACTION_PERIODS.inspect,
} as const;
const CHEER = { crouch: 2, jump: 3, land: 8, recover: 10, sparkle: 18, rest: 26 } as const;
// 摸头只跳一次。任务成功会持续展示，每轮二连跳后留出休息时间。
const CELEBRATE = {
  crouch: 1,
  jump1: 2,
  land1: 7,
  jump2: 9,
  land2: 14,
  recover: 16,
  rest: 24,
  period: 44,
  sparkle_ticks: 2, // 落稳后两颗星交替闪烁
} as const;
const YAWN = { start: 20, end: 45, period: 24 } as const;

/** 常态动作按自身起拍推进，情绪与庆祝动作按触发时刻计拍。 */
export function resolve_mascot_frame(
  pose: MascotPose,
  stance: MascotStance,
  runtime: MascotRuntimeSnapshot,
  reduced_motion: boolean,
): MascotFrame {
  const { interaction, now, tick } = runtime;
  const routine_pose = is_routine_pose(pose);
  const action = routine_pose ? interaction.action.kind : pose;

  if (reduced_motion) return { action, stance, tick: 0, blink: false, bouncing: false };

  let frame_tick = routine_pose ? interaction.action.phase_ticks : tick;
  if (pose === "happy") {
    const start = interaction.happy_until - MASCOT_TIMING.HAPPY_DURATION_MS;
    frame_tick = Math.floor((now - start) / MASCOT_TIMING.TICK_MS);
  } else if (pose === "celebrate" || pose === "yawn") {
    const start =
      interaction.last_active_at + (pose === "yawn" ? MASCOT_TIMING.IDLE_TO_YAWN_MS : 0);
    frame_tick = Math.floor((now - start) / MASCOT_TIMING.TICK_MS);
  }

  // 续走只在落地当拍屈膝，下一拍把双脚交还步态。
  const bounce_ms = stance.kind === "walk" ? MASCOT_TIMING.TICK_MS : MASCOT_TIMING.LAND_BOUNCE_MS;
  return {
    action,
    stance,
    tick: frame_tick,
    blink:
      tick % MASCOT_TIMING.BLINK_PERIOD_TICKS >=
      MASCOT_TIMING.BLINK_PERIOD_TICKS - MASCOT_TIMING.BLINK_DURATION_TICKS,
    bouncing: now - interaction.landed_at < bounce_ms && (routine_pose || pose === "pout"),
  };
}

/** 仅移动图层原点，所有帧共用像素矩阵。 */
function shift(layer: SpriteLayer, dx: number, dy: number): SpriteLayer {
  return dx === 0 && dy === 0 ? layer : { ...layer, x: layer.x + dx, y: layer.y + dy };
}

type Expression = Readonly<{
  eyes: SpriteLayer;
  mouth: SpriteLayer | null;
  hands: readonly SpriteLayer[];
  nod: number;
}>;

/** 静止态道具动作：站姿与坐姿共用，坐姿仅微调茶杯高度避开膝盖。 */
function resolve_prop_expression(
  action: Exclude<MascotAction, "yawn">,
  tick: number,
  stance: MascotStance,
  eyes: SpriteLayer,
): Expression {
  switch (action) {
    case "book": {
      const page = tick % READ.period;
      const reading = page < READ.look_up;
      const gaze = page < READ.center ? -1 : page < READ.right ? 0 : 1;
      const hands: SpriteLayer[] = [];
      if (reading && page >= READ.lift) {
        hands.push(page < READ.turn ? BOOK.lift : page < READ.settle ? BOOK.turn : BOOK.settle);
      }
      hands.push(BOOK.held);
      return {
        hands,
        eyes: reading ? shift(EYES.down, gaze, 0) : eyes,
        mouth: reading ? null : MOUTH.smile,
        nod: reading && page < READ.lift ? 1 : 0,
      };
    }
    case "write": {
      const line = tick % NOTE.period;
      const writing = line < NOTE.pause;
      const pencil = writing
        ? shift(WRITE.pencil, Math.floor(line / NOTE.stroke) % NOTE.strokes, 0)
        : shift(WRITE.pencil, 3, 2);
      return {
        hands: [...ARMS.rest, WRITE.board, WRITE.holder, pencil, WRITE.hand],
        eyes: writing ? EYES.down : eyes,
        mouth: null,
        nod: writing ? 1 : 0,
      };
    }
    case "tea": {
      const sip = tick % DRINK.period;
      const drinking = sip >= DRINK.lift && sip < DRINK.smile;
      const smiling = sip >= DRINK.smile && sip < DRINK.rest;
      // 坐下捧杯时避开膝盖，举到嘴边时仍与站姿对齐。
      const hold = stance.kind === "sit" ? -1 : 0;
      const dy = drinking ? (sip >= DRINK.sip && sip < DRINK.lower ? -3 : hold - 1) : hold;
      const hands = [
        ...ARMS.rest,
        shift(TEA.cup, 0, dy),
        ...TEA.hands.map((hand) => shift(hand, 0, dy)),
      ];
      if (!drinking) {
        hands.push(shift(sip % SWAY_PERIOD < SWAY_PERIOD / 2 ? TEA.steam : TEA.wisp, 0, dy));
      }
      return {
        hands,
        eyes: drinking ? EYES.closed : smiling ? EYES.happy : eyes,
        mouth: drinking ? MOUTH.round : MOUTH.smile,
        nod: 0,
      };
    }
    case "inspect": {
      const scan = tick % SCAN.period;
      const offset =
        scan < SCAN.inward || scan >= SCAN.rest
          ? 2
          : scan < SCAN.focus || scan >= SCAN.outward
            ? 1
            : 0;
      return {
        hands: [...ARMS.rest, shift(INSPECT.glass, offset, 0), shift(INSPECT.hand, offset, 0)],
        eyes,
        mouth: shift(MOUTH.round, -1, 0),
        nod: 0,
      };
    }
  }
}

/** 起步先转头，之后按固定独立节拍均匀推进四帧步态。 */
function resolve_walk(stance: Extract<MascotStance, { kind: "walk" }>) {
  if (stance.walked_ticks === 0) return null;
  const steps = stance.direction < 0 ? STEPS.left : STEPS.right;
  const index = Math.floor((stance.walked_ticks - 1) / WALK_FRAME_TICKS) % steps.length;
  return steps[index]!;
}

/** 手持道具和情绪先决定上身，行走时只替换空闲摆臂，最后按遮挡顺序拼装。 */
export function resolve_mascot_layers(frame: MascotFrame): readonly SpriteLayer[] {
  const { action, stance, tick, blink } = frame;
  const moving = stance.kind === "walk" || stance.kind === "jump";
  const direction = moving ? stance.direction : 0;
  const hair = tick % HAIR.period;
  let dx = 0;
  let dy = 0;
  let nod = 0;
  let tilt = false;
  let eyes = blink
    ? EYES.closed
    : direction < 0
      ? EYES.left
      : direction > 0
        ? EYES.right
        : EYES.open;
  let mouth: SpriteLayer | null = MOUTH.smile;
  let hands: readonly SpriteLayer[] = ARMS.rest;
  let uniform = UNIFORM;
  let legs = FEET.stand;
  let tail = hair >= HAIR.swing && hair < HAIR.settle ? TAIL_END.swing : TAIL_END.down;
  let curl = tail === TAIL_END.swing ? CURL.swing : CURL.down;
  let shadow: SpriteLayer | null = SHADOW;
  const signs: SpriteLayer[] = [];
  let cheering = false; // 摸头和任务成功共用腾空姿势，各自控制节拍和装饰。

  switch (action) {
    case "idle":
      if (stance.kind === "stand" && hair >= HAIR.breathe && hair < HAIR.straighten) dy = 1;
      break;
    case "attention": {
      tilt = tick % WAIT.period < WAIT.straighten;
      if (tilt) eyes = blink ? EYES.curious_closed : EYES.curious;
      hands = ARMS.clasp;
      signs.push(shift(SIGNS.question, 0, tilt ? 0 : 1));
      break;
    }
    case "happy":
      hands = ARMS.fists;
      mouth = MOUTH.grin;
      eyes = EYES.happy;
      if (tick < CHEER.sparkle) signs.push(shift(SIGNS.heart, 0, tick < CHEER.land ? 0 : -2));
      cheering = tick >= CHEER.jump && tick < CHEER.land;
      if (tick >= CHEER.crouch && tick < CHEER.recover) dy = 1;
      if (tick >= CHEER.sparkle && tick < CHEER.rest) signs.push(SIGNS.spark, SIGNS.glint);
      break;
    case "celebrate": {
      const phase = tick % CELEBRATE.period;
      const first = phase >= CELEBRATE.jump1 && phase < CELEBRATE.land1;
      const second = phase >= CELEBRATE.jump2 && phase < CELEBRATE.land2;
      cheering = first || second;
      if (phase >= CELEBRATE.crouch && phase < CELEBRATE.recover) dy = 1;
      hands = ARMS.fists;
      mouth = MOUTH.laugh;
      if (phase < CELEBRATE.rest) eyes = EYES.happy;
      if (phase < CELEBRATE.land1) {
        signs.push(shift(SIGNS.heart, 0, first ? -2 : 0));
      } else if (phase < CELEBRATE.recover) {
        const lift = second ? -1 : 0;
        signs.push(shift(SIGNS.spark, 0, lift), shift(SIGNS.glint, 0, lift));
      } else if (phase < CELEBRATE.rest) {
        signs.push(
          Math.floor(phase / CELEBRATE.sparkle_ticks) % 2 === 0 ? SIGNS.spark : SIGNS.glint,
        );
      }
      break;
    }
    case "pout":
      hands = ARMS.cross;
      eyes = EYES.mad;
      mouth = MOUTH.pout;
      curl = CURL.up;
      tail = TAIL_END.up;
      nod = tick % SHAKE_PERIOD < SHAKE_PERIOD / 2 ? 1 : 0;
      signs.push(SIGNS.anger);
      break;
    case "dragging":
      dy = -1;
      shadow = null;
      hands = ARMS.spread;
      legs = FEET.jump.map((leg) => shift(leg, tick % SWAY_PERIOD < SWAY_PERIOD / 2 ? -1 : 1, 0));
      mouth = MOUTH.round;
      curl = CURL.up;
      tail = TAIL_END.up;
      break;
    case "dizzy": {
      const [star_dx, star_dy] =
        DIZZY_STAR_ORBIT[Math.floor(tick / DIZZY_STAR_STEP_TICKS) % DIZZY_STAR_ORBIT.length]!;
      nod = tick % DIZZY_BREATH_PERIOD < DIZZY_BREATH_PERIOD / 2 ? 6 : 7;
      legs = [];
      uniform = SLEEP_UNIFORM;
      hands = ARMS.sleep;
      tail = TAIL_END.swing;
      curl = CURL.swing;
      eyes = EYES.dizzy;
      mouth = MOUTH.round;
      signs.push(shift(SIGNS.stars, star_dx, star_dy));
      break;
    }
    case "error":
      hands = ARMS.fists;
      eyes = EYES.sad;
      mouth = MOUTH.pout;
      nod = 1;
      signs.push(shift(SIGNS.drop, 0, tick % TEAR.period < TEAR.drop ? 0 : 1));
      break;
    case "yawn":
      eyes = EYES.closed;
      if (tick >= YAWN.start && tick < YAWN.end) {
        mouth = MOUTH.round;
        hands = ARMS.yawn;
      } else nod = tick % YAWN.period < YAWN.period / 2 ? 1 : 0;
      break;
    case "sleep": {
      const nap = tick % NAP_PERIOD;
      nod = nap < 3 ? 6 : 7;
      legs = [];
      uniform = SLEEP_UNIFORM;
      hands = ARMS.sleep;
      tail = TAIL_END.swing;
      curl = CURL.swing;
      eyes = EYES.closed;
      mouth = null;
      signs.push(shift(SIGNS.sleep, 0, -Math.floor(nap / 2)));
      if (nap >= 2) signs.push(shift(SIGNS.deep_sleep, 0, nap >= 4 ? -1 : 0));
      break;
    }
    default:
      ({ eyes, mouth, hands, nod } = resolve_prop_expression(action, tick, stance, eyes));
      if (blink) eyes = EYES.closed;
  }

  if (cheering) {
    hands = ARMS.cheer;
    dy = -2;
    nod = 1;
    legs = FEET.cheer;
    shadow = SMALL_SHADOW;
    tail = TAIL_END.up;
    curl = CURL.up;
  }

  if (stance.kind === "sit") {
    uniform = SEATED_UNIFORM;
    shadow = SEAT_SHADOW;
    // 静坐为主，按坐下相对拍数偶尔左右各晃一下。
    const swing = stance.sat_ticks % SWING.period;
    legs = SITTING_FEET.rest;
    if (swing >= SWING.left && swing < SWING.rest) legs = SITTING_FEET.left;
    if (swing >= SWING.right && swing < SWING.stop) legs = SITTING_FEET.right;
    if (action === "idle") hands = ARMS.sit;
  } else if (moving) {
    const step = stance.kind === "walk" ? resolve_walk(stance) : null;
    dx = direction;
    if (direction > 0) {
      tail = step?.rise ? TAIL_END.swing : TAIL_END.trailing;
      curl = CURL.up;
    } else if (direction < 0) {
      tail = step?.rise ? TAIL_END.down : TAIL_END.extended;
      curl = CURL.swing;
    }
    if (stance.kind === "jump") {
      shadow = null;
      legs = FEET.jump;
      dy = -1;
      nod = 0;
      if (action === "idle") hands = ARMS.spread;
    } else if (step) {
      legs = step.legs;
      dy = step.rise;
      if (action === "idle") hands = step.arms;
    }
  }
  // 落地用整数格屈膝，保持鞋底与像素网格稳定。走动恢复后立即交还步态。
  if (frame.bouncing && (stance.kind === "stand" || stance.kind === "walk")) {
    dy = 1;
    legs = FEET.stand;
  }
  const layers: SpriteLayer[] = [];
  if (shadow) layers.push(shadow);
  layers.push(...legs, shift(uniform, dx, dy));
  const head_y = dy + nod;
  const locks = tail === TAIL_END.swing ? LOCKS.swing : LOCKS.down;
  // 头偏向问号时，左右眼和两边腮红各错开一格，手臂和身体保持正面。
  const head_x = tilt ? dx - 1 : dx;
  // 马尾已贴近画布右缘，靠发梢弯曲表现惯性。头部跟随重心，五官保持一格的侧向偏移。
  layers.push(
    shift(PONYTAIL, 0, head_y),
    shift(tail, 0, head_y),
    shift(HEAD, head_x, head_y),
    shift(locks, head_x, head_y),
    shift(BOW, head_x, head_y),
    shift(curl, head_x, head_y),
  );
  const face_x = head_x + direction;
  layers.push(shift(tilt ? TILTED_BLUSH : BLUSH, face_x, head_y), shift(eyes, face_x, head_y));
  if (mouth) layers.push(shift(mouth, face_x, head_y));
  for (const hand of hands) layers.push(shift(hand, dx, dy));
  layers.push(...signs);
  return layers;
}
