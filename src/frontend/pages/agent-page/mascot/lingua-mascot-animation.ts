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
  SEAT_SHADOW,
  SHADOW,
  SIGNS,
  SITTING_FEET,
  SMALL_SHADOW,
  TAIL_END,
  TEA,
  UNIFORM,
  WRITE,
  type SpriteLayer,
  type SpritePair,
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

// 跨阶和庆祝共用起落曲线。跨阶按速度选帧，庆祝按节拍顺序播放。
const HOP_FRAMES = [
  { body: -1, back: 1, front: 2 },
  { body: -2, back: 2, front: 3 },
  { body: -3, back: 4, front: 3 },
  { body: -2, back: 3, front: 2 },
  { body: -1, back: 2, front: 1 },
] as const;
const HOP_SPEED_STEP_PX_S = 100; // 相邻姿势之间的竖直速度差（px/s），顶点附近为中间帧。
export type MascotHopFrame = (typeof HOP_FRAMES)[number];

/** 上下台阶的飞行时长不同，按竖直速度定位到起跳、顶点或下落。 */
export function resolve_mascot_hop_frame(vy: number, on_ground: boolean): MascotHopFrame | null {
  // 触地滑行和抛物线顶点的竖直速度都可能为零，前者必须保持落脚姿势。
  if (on_ground) return null;
  const peak = Math.floor(HOP_FRAMES.length / 2);
  const step = peak + Math.round(vy / HOP_SPEED_STEP_PX_S);
  return HOP_FRAMES[Math.max(0, Math.min(HOP_FRAMES.length - 1, step))]!;
}

type FrameStance =
  | Exclude<MascotStance, { kind: "jump" }>
  | (Extract<MascotStance, { kind: "jump" }> & Readonly<{ hop: MascotHopFrame | null }>);
type Blink = "open" | "closing" | "closed" | "opening";

export type MascotFrame = Readonly<{
  action: Exclude<MascotPose, "working"> | MascotAction;
  stance: FrameStance;
  tick: number;
  blink: Blink;
  bouncing: boolean;
}>;

// 普通眼睛在合眼前后各半闭一拍。只有两种眼形的动作沿用整个闭眼时段。
function resolve_blink(tick: number): Blink {
  const start = MASCOT_TIMING.BLINK_PERIOD_TICKS - MASCOT_TIMING.BLINK_DURATION_TICKS;
  const phase = (tick % MASCOT_TIMING.BLINK_PERIOD_TICKS) - start;
  if (phase === -1) return "closing";
  if (phase < 0) return "open";
  return phase === MASCOT_TIMING.BLINK_DURATION_TICKS - 1 ? "opening" : "closed";
}

/** 常态动作按自身起拍推进，情绪与庆祝动作按触发时刻计拍。 */
export function resolve_mascot_frame(
  pose: MascotPose,
  stance: FrameStance,
  runtime: MascotRuntimeSnapshot,
  reduced_motion: boolean,
): MascotFrame {
  const { interaction, now, tick } = runtime;
  const routine_pose = is_routine_pose(pose);
  const action = routine_pose ? interaction.action.kind : pose;

  if (reduced_motion) return { action, stance, tick: 0, blink: "open", bouncing: false };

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
    blink: resolve_blink(tick),
    bouncing: now - interaction.landed_at < bounce_ms && (routine_pose || pose === "pout"),
  };
}

/** 仅移动图层原点，所有帧共用像素矩阵。 */
function shift(layer: SpriteLayer, dx: number, dy: number): SpriteLayer {
  return dx === 0 && dy === 0 ? layer : { ...layer, x: layer.x + dx, y: layer.y + dy };
}

// 这些部件只在拼装本帧时使用，不写回交互、物理或会话状态。
type Parts = {
  head_x: number;
  head_y: number;
  body_y: number;
  gaze: number;
  eyes: SpriteLayer;
  mouth: SpriteLayer | null;
  blush: SpriteLayer;
  arms: SpritePair | null;
  curl: SpriteLayer;
  tail: SpriteLayer;
  feet: SpritePair | null;
  shadow: SpriteLayer | null;
  props: SpriteLayer[];
  signs: SpriteLayer[];
};

/** 左右肢体默认同步升降，迈步或单手动作可单独指定右侧位移。 */
function shift_pair_y(pair: SpritePair, left: number, right = left): SpritePair {
  return [shift(pair[0], 0, left), shift(pair[1], 0, right)];
}

const IDLE = {
  bend: 14,
  nod: 16,
  curl: 17,
  swing: 18,
  raise: 22,
  flick: 23,
  straighten: 24,
  return_tail: 25,
  settle: 27,
  rest: 29,
} as const;

/** 以待机发梢和呆毛为底，其他动作只覆盖需要改变的部件。 */
function base_parts(tick: number): Parts {
  const t = tick % MASCOT_ACTION_PERIODS.idle;
  return {
    head_x: 0,
    head_y: 0,
    body_y: 0,
    gaze: 0,
    eyes: EYES.open,
    mouth: MOUTH.smile,
    blush: BLUSH.normal,
    arms: ARMS.rest,
    feet: FEET,
    shadow: SHADOW,
    // 发梢比肩膀晚几拍回落，脚底不跟着呼吸起伏。
    curl:
      t >= IDLE.curl && t < IDLE.raise
        ? CURL.up
        : t >= IDLE.flick && t < IDLE.settle
          ? CURL.swing
          : CURL.down,
    tail:
      t < IDLE.swing || t >= IDLE.rest
        ? TAIL_END.down
        : t < IDLE.return_tail
          ? TAIL_END.inward
          : TAIL_END.outward,
    props: [],
    signs: [],
  };
}

const SHY = {
  gather: 2,
  clasp: 4,
  bow: 6,
  lift_heart: 8,
  touch: 9,
  nod: 10,
  swing: 12,
  sparkle: 18,
  release: 19,
  rise: 22,
  lower: 25,
  fade: 26,
  rest: 27,
} as const;

/** 摸头时脚底不动，收手低头，脸红后再抬头。笑眼不叠加日常眨眼。 */
function apply_shy(parts: Parts, t: number): void {
  parts.eyes = EYES.shy;
  parts.mouth = MOUTH.grin;
  parts.arms = ARMS.idle;
  if (t >= SHY.gather && t < SHY.rest) {
    parts.arms = t >= SHY.clasp && t < SHY.lower ? ARMS.snuggle : ARMS.inward;
    parts.blush = BLUSH.shy;
  }
  if (t >= SHY.bow && t < SHY.rise) {
    const touching = t >= SHY.touch && t < SHY.release;
    parts.head_y = 1;
    parts.curl = t < SHY.nod ? CURL.up : CURL.down;
    parts.tail = t < SHY.swing ? TAIL_END.outward : TAIL_END.inward;
    parts.blush = BLUSH.rosy;
    parts.mouth = MOUTH.shy;
    parts.arms = touching ? ARMS.touch : shift_pair_y(ARMS.hug, 1);
  }

  if (t < SHY.sparkle) {
    parts.signs.push(shift(SIGNS.heart, 0, t < SHY.lift_heart ? 0 : t < SHY.nod ? -1 : -2));
  } else if (t < SHY.fade) parts.signs.push(SIGNS.spark, SIGNS.glint);
}

const CELEBRATE = {
  first: 2,
  second: 9,
  recover: 16,
  rest: 24,
  period: 44,
  sparkle: 2,
} as const;

/** 庆祝在原有的两段腾空窗口内做完整的起落，最高点收腿，落地后屈膝。 */
function apply_celebration(parts: Parts, tick: number): void {
  const t = tick % CELEBRATE.period;
  if (t >= CELEBRATE.rest) return;
  const first_end = CELEBRATE.first + HOP_FRAMES.length;
  const air = t - (t < first_end ? CELEBRATE.first : CELEBRATE.second);
  const hop = HOP_FRAMES[air];
  parts.eyes = EYES.bright;
  parts.mouth = MOUTH.laugh;
  parts.arms = ARMS.tight;
  if (hop) {
    parts.head_y = parts.body_y = hop.body;
    parts.shadow = SMALL_SHADOW;
    const tucked = hop.body < -1; // 离地后收腿、压低呆毛，给最高点留出空间。
    parts.feet = shift_pair_y(FEET, tucked ? hop.body - 1 : hop.body);
    parts.curl = tucked ? CURL.flat : CURL.up;
    parts.tail = air < 2 ? TAIL_END.trailing : TAIL_END.lifted;
    parts.arms = tucked ? ARMS.raised : ARMS.cheer;
  } else if (t >= CELEBRATE.first - 1 && t < CELEBRATE.recover) {
    parts.head_y = parts.body_y = 1;
    parts.tail = TAIL_END.inward;
    parts.curl = CURL.flat;
  }
  if (t < first_end) {
    parts.signs.push(shift(SIGNS.heart, 0, t < CELEBRATE.first ? 0 : -2));
  } else if (t < CELEBRATE.recover) {
    const y = hop ? -1 : 0;
    parts.signs.push(shift(SIGNS.spark, 0, y), shift(SIGNS.glint, 0, y));
  } else {
    parts.signs.push(Math.floor(t / CELEBRATE.sparkle) % 2 === 0 ? SIGNS.spark : SIGNS.glint);
  }
}

const READ = { lower: 2, turn: 25, look_up: 35, rest: 38 } as const;
const PAGE_GRIP = [3, 2, 1, 1, 0, 0, 0, 1, 2, 3] as const;

/** 每张书页保持两拍，握页的手逐拍移动。 */
function apply_book(parts: Parts, tick: number): void {
  const t = tick % MASCOT_ACTION_PERIODS.book;
  const page_tick = t - READ.turn;
  const page = BOOK.pages[Math.floor(page_tick / 2)];
  const y = t === 0 || t >= READ.rest ? 1 : 0;
  parts.arms = ARMS.book;
  if (t < READ.look_up) {
    parts.eyes = EYES.down;
    parts.mouth = null;
    if (t >= READ.lower && t < READ.turn) parts.head_y = 1;
  }
  // 书页在封面后面经过，翻页的手在封面前面移动。
  if (page) parts.props.push(page);
  parts.props.push(shift(BOOK.cover, 0, y), shift(BOOK.hands[0], 0, y));
  parts.props.push(
    page
      ? shift(
          BOOK.grip,
          PAGE_GRIP[page_tick]!,
          page_tick === 0 || page_tick === PAGE_GRIP.length - 1 ? 1 : 0,
        )
      : shift(BOOK.hands[1], 0, y),
  );
}

const NOTE = {
  stroke: [2, 2, 1, 1, 1, 0, 0, 1, 0, 0, 0, 1, 2, 2],
  end_line: 26,
  pause: 27,
  reset: 33,
} as const;

/** 纸面朝向灵瓜娘。手和笔一起移动，背板遮住笔尖，托板的手搭在外沿。 */
function apply_writing(parts: Parts, tick: number): void {
  const t = tick % MASCOT_ACTION_PERIODS.write;
  const writing = t < NOTE.pause;
  const dx = writing ? NOTE.stroke[t % NOTE.stroke.length]! : t < NOTE.reset ? 3 : 2;
  const dy = t >= NOTE.stroke.length && t < NOTE.end_line ? 1 : 0;
  parts.arms = null;
  parts.gaze = -1;
  if (writing) {
    parts.head_y = -1;
    parts.eyes = EYES.down;
    parts.mouth = null;
  }
  parts.props.push(
    WRITE.sleeve,
    shift(WRITE.hand, dx, dy),
    shift(WRITE.pencil, dx, dy),
    WRITE.board,
    WRITE.support,
  );
}

const DRINK = { lift: 13, sip_height: 4, last_sip: 29, steam: 36, rest: 40, wisp: 3 } as const;

/** 双手随杯子升降。杯口遮住嘴时闭眼，离嘴的第一拍就笑，避免放杯途中又低头。 */
function apply_tea(parts: Parts, tick: number, seated: boolean): void {
  const t = tick % MASCOT_ACTION_PERIODS.tea;
  const hold = seated ? 2 : 1; // 坐下时杯底避开晃动的膝盖。
  const after_sip = Math.max(0, t - DRINK.last_sip); // 每拍下降一格，杯子停稳后继续计拍。
  const height = Math.max(hold, Math.min(t - DRINK.lift, DRINK.sip_height - after_sip));
  parts.arms = ARMS.tea;
  if (height === DRINK.sip_height) {
    parts.eyes = EYES.closed;
    parts.mouth = null;
  } else if (after_sip > 0 && t < DRINK.rest) {
    parts.eyes = EYES.happy;
    parts.mouth = MOUTH.grin;
  } else if (height > hold) parts.eyes = EYES.down;
  if (t < DRINK.lift || t > DRINK.steam) {
    const steam = TEA.steam[Math.floor(t / DRINK.wisp) % TEA.steam.length]!;
    parts.props.push(shift(steam, 1, 1 - height));
  }
  parts.props.push(shift(TEA.cup, 0, -height), ...shift_pair_y(TEA.hands, -height));
}

const YAWN = {
  sleepy: 8,
  lift: 14,
  shut: 15,
  cover: 16,
  stretch: 20,
  open: 23,
  higher: 25,
  lower: 31,
  close: 34,
  relax: 37,
  release: 41,
  wake: 43,
  rest: 48,
} as const;

/** 哈欠前后身体下沉，坐姿放手时回到膝上。 */
function apply_yawn(parts: Parts, t: number, seated: boolean): void {
  if (t >= YAWN.sleepy && t < YAWN.rest) {
    parts.eyes = t < YAWN.shut || t >= YAWN.wake ? EYES.drowsy : EYES.closed;
  }
  if (t >= YAWN.cover && t < YAWN.release) {
    const stretch = t >= YAWN.stretch && t < YAWN.relax;
    const lift = t >= YAWN.higher && t < YAWN.lower ? 0 : 1;
    parts.arms = shift_pair_y(stretch ? ARMS.yawn : ARMS.half_raise, lift, 0);
    parts.mouth = t >= YAWN.open && t < YAWN.close ? MOUTH.yawn : MOUTH.round;
    parts.curl = CURL.up;
    parts.tail = stretch ? TAIL_END.outward : TAIL_END.down;
    if (stretch) parts.head_y = -1;
  } else if ((t >= YAWN.sleepy && t < YAWN.lift) || (t >= YAWN.release && t < YAWN.rest)) {
    parts.head_y = parts.body_y = 1;
    parts.curl = CURL.flat;
  } else if (seated) parts.arms = ARMS.lap;
}

const NAP = { period: 6, step: 2 } as const;
const DIZZY_ORBIT = [
  [0, -2],
  [1, -3],
  [3, -4],
  [5, -4],
  [7, -4],
  [9, -3],
  [10, -2],
  [9, -1],
  [7, 0],
  [5, 0],
  [3, 0],
  [1, -1],
] as const;

/** 趴下时身体收在手臂后面。睡眠使用降频节拍，眩晕时两颗金星相隔半圈。 */
function apply_prone(parts: Parts, tick: number, asleep: boolean): void {
  const period = asleep ? NAP.period : DIZZY_ORBIT.length;
  const t = tick % period;
  const lowered = t >= period / 2;
  parts.head_y = lowered ? 7 : 6;
  parts.feet = null;
  parts.eyes = asleep ? EYES.closed : EYES.dizzy;
  parts.mouth = asleep ? null : MOUTH.round;
  parts.arms = asleep ? ARMS.sleep : ARMS.dizzy;
  parts.curl = asleep ? CURL.up : CURL.down;
  parts.tail = asleep ? (lowered ? TAIL_END.down : TAIL_END.inward) : TAIL_END.outward;
  if (asleep) {
    const rise = Math.floor(t / NAP.step);
    parts.signs.push(shift(SIGNS.sleep, 0, -rise));
    if (rise) parts.signs.push(shift(SIGNS.deep_sleep, 0, 1 - rise));
  } else {
    for (const index of [t, (t + period / 2) % period]) {
      const [x, y] = DIZZY_ORBIT[index]!;
      parts.signs.push(shift(y < -2 ? SIGNS.glimmer : SIGNS.star, x, y));
    }
  }
}

const SCAN = { focus: 11, lower: 28, range: 3 } as const;
const POUT = { period: 15, lift: 3, puff: 4, settle: 5, lower: 7, fade: 9 } as const;
const WAIT = { period: 40, tilt: 4, rise: 6, fall: 25, straighten: 27 } as const;
const TEAR = { period: 20, lower: 4, drop: 6, end: 17 } as const;
const DANGLE = [-1, -1, 0, 1, 1, 1, 0, -1] as const;

/** 先画动作专属表情，再给普通眼形叠加眨眼。 */
function apply_action(parts: Parts, frame: MascotFrame): void {
  const { action, stance, tick, blink } = frame;
  const seated = stance.kind === "sit";
  const closed = blink === "closed" || blink === "opening";
  switch (action) {
    case "idle": {
      if (stance.kind === "walk" || stance.kind === "jump") break;
      const t = tick % MASCOT_ACTION_PERIODS.idle;
      if (t >= IDLE.bend && t < IDLE.straighten) parts.body_y = 1;
      if (t >= IDLE.nod && t < IDLE.raise) parts.head_y = 1;
      parts.arms = seated ? ARMS.lap : ARMS.idle;
      break;
    }
    case "happy":
      apply_shy(parts, tick);
      break;
    case "celebrate":
      apply_celebration(parts, tick);
      break;
    case "pout": {
      const t = tick % POUT.period;
      parts.eyes = EYES.angry;
      parts.mouth = MOUTH.pout;
      parts.arms = t >= POUT.lift && t < POUT.lower ? shift_pair_y(ARMS.folded, -1) : ARMS.folded;
      parts.head_y = t < POUT.lift ? 1 : 0;
      parts.curl = t < POUT.lift ? CURL.up : CURL.swing;
      parts.tail = t < POUT.settle ? TAIL_END.outward : TAIL_END.down;
      parts.signs.push(shift(t >= POUT.fade ? SIGNS.puff : SIGNS.anger, 0, t < POUT.puff ? 0 : -1));
      break;
    }
    case "attention": {
      const t = tick % WAIT.period;
      const tilt = t >= WAIT.tilt && t < WAIT.straighten;
      if (tilt) {
        parts.head_x = -1;
        parts.eyes = closed ? EYES.curious_closed : EYES.curious;
        parts.blush = BLUSH.tilted;
      }
      parts.mouth = MOUTH.round;
      parts.arms = shift_pair_y(ARMS.chin, tilt ? 1 : 2, 0);
      parts.signs.push(shift(SIGNS.question, 0, t < WAIT.rise || t >= WAIT.fall ? 1 : 0));
      break;
    }
    case "error": {
      const t = tick % TEAR.period;
      parts.head_y = 1;
      parts.eyes = EYES.sad;
      parts.mouth = MOUTH.sob;
      parts.arms = t < TEAR.lower ? shift_pair_y(ARMS.fists, -1) : ARMS.fists;
      if (t < TEAR.end) parts.signs.push(shift(SIGNS.drop, 0, Math.floor(t / TEAR.drop)));
      break;
    }
    case "dragging": {
      const t = tick % DANGLE.length;
      const swing = DANGLE[t]!;
      parts.head_y = parts.body_y = -1;
      parts.eyes = EYES.squeeze;
      parts.mouth = MOUTH.round;
      parts.arms = ARMS.spread;
      parts.feet = [
        shift(FEET[0], swing, swing > 0 ? -2 : -1),
        shift(FEET[1], swing, swing < 0 ? -2 : -1),
      ];
      parts.shadow = null;
      parts.tail = t < DANGLE.length / 2 ? TAIL_END.lifted : TAIL_END.trailing;
      parts.curl = t < DANGLE.length / 2 ? CURL.up : CURL.swing;
      break;
    }
    case "book":
      apply_book(parts, tick);
      break;
    case "write":
      apply_writing(parts, tick);
      break;
    case "tea":
      apply_tea(parts, tick, seated);
      break;
    case "inspect": {
      const t = tick % MASCOT_ACTION_PERIODS.inspect;
      const y = Math.min(SCAN.range, Math.max(0, SCAN.focus - t, t - SCAN.lower));
      const x = y > 1 ? 1 : 0;
      parts.arms = ARMS.inspect;
      const glass = y > 0 ? INSPECT.glass : closed ? INSPECT.closed : INSPECT.eye;
      if (y === 0) parts.mouth = MOUTH.round;
      parts.props.push(shift(glass, x, y), shift(INSPECT.grip, x, y));
      break;
    }
    case "yawn":
      apply_yawn(parts, tick % MASCOT_ACTION_PERIODS.yawn, seated);
      break;
    case "sleep":
    case "dizzy":
      apply_prone(parts, tick, action === "sleep");
      break;
  }
  if (parts.eyes === EYES.open || parts.eyes === EYES.down) {
    if (blink === "closed") parts.eyes = EYES.blink;
    else if (blink !== "open") parts.eyes = EYES.half;
  }
}

// 双脚的横移量与抬高量，四拍换脚。支撑脚不随肩膀上移，鞋尖保持朝前。
const WALK = [
  [0, 0, 0, 0],
  [0, 1, 0, 0],
  [1, 2, 0, 0],
  [1, 1, 0, 0],
  [1, 0, 0, 0],
  [0, 0, -1, 1],
  [0, 0, 0, 2],
  [0, 0, 0, 1],
] as const;
const SWING = { period: 48, left: 13, right: 20 } as const;

/** 双脚按落座时长交替摆动，切换手中道具时继续原来的节奏。 */
function sitting_feet(tick: number, holding_pad: boolean): SpritePair {
  const t = tick % SWING.period;
  // 怀里有书或写字板时只抬一格，给鞋面留出空间。
  const high = holding_pad ? 1 : 2;
  const arc = [0, 1, high, high, 1];
  function foot(side: 0 | 1, start: number): SpriteLayer {
    const height = arc[t - start];
    return height ? shift(SITTING_FEET.kick[side], 0, -height) : SITTING_FEET.rest[side];
  }
  return [foot(0, SWING.left), foot(1, SWING.right)];
}

/** 换向时对调双脚，摆臂比换脚提前一拍。 */
function apply_walk(
  parts: Parts,
  stance: Extract<MascotStance, { kind: "walk" }>,
  empty_hands: boolean,
): void {
  if (stance.walked_ticks === 0) return; // 起步先转向，下一拍才迈脚。
  const { direction } = stance;
  const step = (stance.walked_ticks - 1) % WALK.length;
  const [x1, y1, x2, y2] = WALK[step]!;
  const reversed = direction < 0;
  parts.feet = [
    shift(FEET[reversed ? 1 : 0], x1 * direction, -y1),
    shift(FEET[reversed ? 0 : 1], x2 * direction, -y2),
  ];
  const stride = WALK.length / 2;
  const high = step % stride >= stride / 2;
  parts.head_y = parts.body_y = high ? -1 : 0;
  if (reversed) parts.tail = high ? TAIL_END.outward : TAIL_END.down;
  else parts.tail = high ? TAIL_END.inward : TAIL_END.trailing;
  parts.curl = high ? CURL.up : CURL.swing;
  const reach = (step + 1) % WALK.length;
  if (empty_hands && reach % stride < stride / 2) {
    const first_half = reach < stride;
    parts.arms = first_half === reversed ? ARMS.reach_left : ARMS.reach_right;
  }
}

/** 跨阶腾空优先于落地回弹，触地滑行时保持屈膝。 */
function apply_stance(parts: Parts, frame: MascotFrame): void {
  const { action, stance, bouncing } = frame;
  if (stance.kind === "sit") {
    parts.feet = sitting_feet(stance.sat_ticks, action === "book" || action === "write");
    parts.shadow = SEAT_SHADOW;
    return;
  }

  // 脸、领口和骨盆共用中线。转向只让眼线、眼睛和嘴一起偏移一格。
  if (action === "idle" && stance.kind !== "stand") parts.gaze = stance.direction;
  if (stance.kind === "walk") apply_walk(parts, stance, action === "idle");
  if (stance.kind === "jump" && stance.hop) {
    const { body, back, front } = stance.hop;
    parts.head_y = parts.body_y = body;
    parts.shadow = null;
    parts.curl = body < -1 ? CURL.flat : CURL.up;
    parts.tail = body === -1 ? TAIL_END.trailing : TAIL_END.lifted;
    parts.feet =
      stance.direction < 0 ? shift_pair_y(FEET, -front, -back) : shift_pair_y(FEET, -back, -front);
    if (action === "idle") {
      parts.arms = ARMS.spread;
      parts.mouth = MOUTH.round;
    }
    return;
  }
  if (bouncing || stance.kind === "jump") {
    parts.head_y = parts.body_y = 1;
    parts.feet = FEET;
    parts.curl = CURL.up;
  }
}

/** 先确定动作和站坐步态，再按遮挡顺序拼图。马尾根部、发结和五官共用头部原点。 */
export function resolve_mascot_layers(frame: MascotFrame): readonly SpriteLayer[] {
  const parts = base_parts(frame.tick);
  apply_action(parts, frame);
  apply_stance(parts, frame);
  const { shadow, feet, body_y, head_x, head_y, gaze, tail, arms } = parts;
  const layers: SpriteLayer[] = [];
  if (shadow) layers.push(shadow);
  if (feet === null) {
    layers.push(UNIFORM.prone);
  } else {
    layers.push(
      ...feet,
      shift(UNIFORM.collar, 0, body_y),
      frame.stance.kind === "sit" ? UNIFORM.seated : shift(UNIFORM.skirt, 0, Math.min(0, body_y)),
      shift(UNIFORM.bow, 0, body_y),
    );
  }
  layers.push(
    shift(HEAD, head_x, head_y),
    shift(tail === TAIL_END.inward ? LOCKS.swing : LOCKS.down, head_x, head_y),
    shift(parts.curl, head_x, head_y),
    shift(BOW, head_x, head_y),
    shift(tail, head_x, head_y),
    shift(parts.blush, head_x, head_y),
    shift(parts.eyes, head_x + gaze, head_y),
  );
  if (parts.mouth) layers.push(shift(parts.mouth, head_x + gaze, head_y));
  if (arms) layers.push(shift(arms[0], 0, body_y), shift(arms[1], 0, body_y));
  // 脚下平台变化也可能在持物中途触发跨阶。道具跟手臂一起升降，表情符号留在画布原位。
  for (const prop of parts.props) layers.push(shift(prop, 0, body_y));
  layers.push(...parts.signs);
  return layers;
}
