import type { MascotFrame } from "./lingua-mascot-state";

export const MASCOT_GRID_SIZE = 28; // 逻辑像素画布边长（28×28）
export const MASCOT_PIXEL_SIZE = 2; // 单个逻辑像素对应的 CSS 像素倍数
export const MASCOT_CANVAS_CSS_SIZE = MASCOT_GRID_SIZE * MASCOT_PIXEL_SIZE; // 最终渲染尺寸 56×56px

export type MascotTheme = "light" | "dark"; // 桌宠像素色板主题
export type SpriteLayer = Readonly<{ x: number; y: number; rows: readonly string[] }>; // 单层像素矩阵与画布偏移

type Palette = Readonly<Record<string, string>>; // 色键到 CSS 颜色的映射表

/**
 * 精简清爽的明暗双主题色板：
 * 统一使用干净深梅棕细轮廓，银紫灰发影拉开白发与浅肤色的刘海层次。
 */
export const MASCOT_PALETTES: Readonly<Record<MascotTheme, Palette>> = Object.freeze({
  light: Object.freeze({
    o: "#5c3b47", // 干净深梅棕统一轮廓
    w: "#ffffff", // 纯洁亮白发、书页
    h: "#cfc9df", // 银紫灰：发影分层、书页字纹与翻页阴影
    r: "#e53256", // 亮绯红：蝴蝶结、领结、赤瞳主体、爱心、怒筋
    R: "#9e1c38", // 深绯红：赤瞳上半深部、蝴蝶结暗部
    m: "#ff85a0", // 樱粉反光：赤瞳底部亮泽
    g: "#ffffff", // 瞳孔高光点
    s: "#fff3ec", // 白净通透暖肌
    p: "#ffa8be", // 清爽樱粉腮红
    u: "#303546", // 深炭蓝灰水手服
    U: "#4d556e", // 水手服百褶裙竖向高光
    c: "#f4f6fa", // 水手服白领与白袖口
    d: "rgba(37, 39, 44, 0.14)", // 柔和地面影
    y: "#d97924", // 暖橙：灯泡光芒、精装书封皮、提示符、火花
    l: "#ffe47a", // 暖黄：闪亮小灯泡灯芯
    b: "#3b82f6", // 委屈汗滴蓝
    z: "#717783", // 瞌睡 zZ
  }),
  dark: Object.freeze({
    o: "#38232c",
    w: "#faf7fc",
    h: "#c0b8d4",
    r: "#ef4466",
    R: "#b02240",
    m: "#ff94ac",
    g: "#ffffff",
    s: "#fceee5",
    p: "#ff9eb6",
    u: "#383e52",
    U: "#5a6380",
    c: "#f4f6fa",
    d: "rgba(0, 0, 0, 0.34)",
    y: "#f49a51",
    l: "#ffea8a",
    b: "#60a5fa",
    z: "#aab1bc",
  }),
});

/** 头部基底 0（x=1, y=0）：清晰 M 形碎齐刘海、外撇左侧长鬓角、纤细右侧高马尾与蝴蝶结。 */
const HEAD_BASE_0: SpriteLayer = Object.freeze({
  x: 1,
  y: 0,
  rows: [
    "..........oo............",
    ".........owwo...........",
    "..........oow...........",
    "......oooooooo..........",
    "....oowwwwwwwwoo..oo....",
    "...owwwwwwwwwwwworrro...",
    "..owwwhwwwwwhwwworRro...",
    "..owwhwwwhwwwhwworRwo...",
    ".owwhhwhwhhhwhhhwowhwo..",
    ".owwhsswhwhhwsshwowhwo..",
    ".owhsssswhwhsssshowwwo..",
    ".owhssssssssssssho.owo..",
    ".owhssssssssssssho.oho..",
    ".owhssssssssssssho..o...",
    ".owhssssssssssssho......",
    "owwosssssssssssho.......",
    "owo.osssssssssoo........",
    ".o...ooossssooo.........",
  ],
});

/** 头部基底 1：呆毛与右侧纤细马尾呼吸轻晃 1px。 */
const HEAD_BASE_1: SpriteLayer = Object.freeze({
  x: 1,
  y: 0,
  rows: [
    "...........oo...........",
    "..........owwo..........",
    "..........oow...........",
    "......oooooooo..........",
    "....oowwwwwwwwoo..oo....",
    "...owwwwwwwwwwwworrro...",
    "..owwwhwwwwwhwwworRro...",
    "..owwhwwwhwwwhwworRwo...",
    ".owwhhwhwhhhwhhhwowwwo..",
    ".owwhsswhwhhwsshwowhwo..",
    ".owhsssswhwhssssho.owo..",
    ".owhssssssssssssho.oho..",
    ".owhssssssssssssho..o...",
    ".owhssssssssssssho......",
    ".owhssssssssssssho......",
    "owwosssssssssssho.......",
    "owo.osssssssssoo........",
    ".o...ooossssooo.........",
  ],
});

/** 表情叠层（相对头部原点偏移 x=4, y=11，宽 14 高 5）。 */
const FACE_OPEN: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".sgRrssssgRrs.", ".sRrrssssRrrs.", ".srmmssssrmms.", "sppsssssssspps", "..ssssssssss.."],
});

const FACE_BLINK: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssssssssssss.", ".sooossssooos.", ".ssssssssssss.", "sppsssssssspps", "..ssssssssss.."],
});

const FACE_HAPPY: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssossssssoss.", ".so.osssso.os.", ".ssssssssssss.", "sppsssrrssspps", "..ssssrrssss.."],
});

const FACE_SLEEP: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssssssssssss.", ".ssssssssssss.", ".sooossssooos.", "sppsssssssspps", "..ssssssssss.."],
});

const FACE_ERROR: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssssssssssss.", ".sooossssooos.", ".ssssssssssss.", "sppssssossspps", "..ssssssssss.."],
});

const FACE_POUT: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".so.ssssss.os.", ".ssossssssoss.", ".so.ssssss.os.", "sppppsssspppps", "..ssssssssss.."],
});

const FACE_DIZZY_0: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".sR.RssssR.Rs.", ".ssRssssssRss.", ".sR.RssssR.Rs.", "sppppsssspppps", "..ssssssssss.."],
});

const FACE_DIZZY_1: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssRssssssRss.", ".sR.RssssR.Rs.", ".ssRssssssRss.", "sppppsssspppps", "..ssssssssss.."],
});

const FACE_YAWN: SpriteLayer = Object.freeze({
  x: 4,
  y: 11,
  rows: [".ssssssssssss.", ".sooossssooos.", ".ssssssssssss.", "sppsssorssspps", "..ssssrrssss.."],
});

/** 水手服躯干：实心深炭蓝灰肩部 + 细白 V 字领边 + 鲜红领结 + 收腰竖褶短裙。 */
const TORSO_SAILOR: SpriteLayer = Object.freeze({
  x: 5,
  y: 18,
  rows: [
    "ouucRrrRcuuo",
    "ouuucRRcuuuo",
    "ouuuorrouuuo",
    ".ouuuuuuuuo.",
    "ouUuUuUuUuUo",
    "ouUuUuUuUuUo",
    ".oooooooooo.",
  ],
});

/** 伏案趴睡躯干：封圆下颌并微露深炭蓝水手衣身，衬托两旁圆润小手。 */
const TORSO_NAP: SpriteLayer = Object.freeze({
  x: 5,
  y: 23,
  rows: [".ouuuuuuuuo.", "ouuuoooouuuo", "ouuuuuuuuuuo", ".oooooooooo."],
});

/** 手臂与动作叠层：短袖带白色水手袖口边，清晰区分衣身与手臂。 */
const ARMS_REST: SpriteLayer = Object.freeze({
  x: 3,
  y: 19,
  rows: [".ou..........uo.", "ouc..........cuo", "os............so", ".o............o."],
});

const ARMS_WAVE_0: SpriteLayer = Object.freeze({
  x: 1,
  y: 16,
  rows: [
    ".oo..............",
    "osso.............",
    ".oco.............",
    "..ou..........uo.",
    ".............cuo.",
    "..............so.",
  ],
});

const ARMS_WAVE_1: SpriteLayer = Object.freeze({
  x: 0,
  y: 14,
  rows: [
    ".oo...............",
    "osso..............",
    ".oco..............",
    "..ou..............",
    "....oo............",
    "...............uo.",
    "..............cuo.",
    "...............so.",
  ],
});

const ARMS_CHEER: SpriteLayer = Object.freeze({
  x: 1,
  y: 16,
  rows: [
    ".oo..............oo.",
    "osso............osso",
    ".oco............oco.",
    "..ou............uo..",
  ],
});

const ARMS_STRETCH: SpriteLayer = Object.freeze({
  x: 2,
  y: 15,
  rows: ["oo..............oo", "sso............oss", ".co............oc.", "..ou..........uo.."],
});

const ARMS_POUT: SpriteLayer = Object.freeze({
  x: 3,
  y: 19,
  rows: [".ou..........uo.", "ocou........uoco", "oso..........oso", ".oo..........oo."],
});

const ARMS_SPREAD: SpriteLayer = Object.freeze({
  x: 3,
  y: 19,
  rows: [".ou..........uo.", "ocs..........sco", "os............so", ".o............o."],
});

/** Agent 思考与处理（working）：右前摊开精装书，以静读 → 掀角 → 翻页过脊单向循环，避开马尾并保留红领结。 */
const ARMS_BOOK_OPEN: SpriteLayer = Object.freeze({
  x: 3,
  y: 19,
  rows: [
    ".ou.......oooo.oooo.",
    "ouc......oyhhwowhhyo",
    ".oso.....oywwwowwwyo",
    "..oo.....oywhwowhhyo",
    ".........ooyyyoyyyoo",
    "..........ooooooooo.",
  ],
});

const ARMS_BOOK_LIFT: SpriteLayer = Object.freeze({
  x: 3,
  y: 17,
  rows: [
    "................ooo.",
    "...............owwwo",
    ".ou.......ooooowhwho",
    "ouc......oyhhwowwwyo",
    ".oso.....oywwwowhhyo",
    "..oo.....oywhwowwwyo",
    ".........ooyyyoyyyoo",
    "..........ooooooooo.",
  ],
});

const ARMS_BOOK_TURN: SpriteLayer = Object.freeze({
  x: 3,
  y: 17,
  rows: [
    "............ooo.....",
    "...........owhwo....",
    ".ou.......oowhwoooo.",
    "ouc......oyhhwowhhyo",
    ".oso.....oywwwowwwyo",
    "..oo.....oywhwowhhyo",
    ".........ooyyyoyyyoo",
    "..........ooooooooo.",
  ],
});

/** 批量翻译（batch_working）：双臂带白袖口元气交替上下快敲节拍。 */
const ARMS_BUSY_0: SpriteLayer = Object.freeze({
  x: 2,
  y: 17,
  rows: [
    "oo................",
    "sso...............",
    ".co..........uo...",
    "..ou........cuo...",
    ".............so...",
    "..............o...",
  ],
});

const ARMS_BUSY_1: SpriteLayer = Object.freeze({
  x: 2,
  y: 17,
  rows: [
    "................oo",
    "...............oss",
    "..ou..........oc..",
    ".ouc..........uo..",
    ".os...............",
    "..o...............",
  ],
});

/** 伏案趴睡前臂：两只圆润小手与白袖口搭在顶边两旁。 */
const ARMS_NAP: SpriteLayer = Object.freeze({
  x: 3,
  y: 23,
  rows: ["..ooo......ooo..", ".ocsso....ossco.", "oucsso....osscuo", ".ooooo....ooooo."],
});

/** 下半身腿脚与地面影叠层。 */
const LEGS_STAND: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: ["..oo..oo..", "..oo..oo..", "dddddddddd"],
});

const LEGS_JUMP: SpriteLayer = Object.freeze({
  x: 7,
  y: 24,
  rows: [".oo..oo.", ".oo..oo.", "........", "dddddddd"],
});

/** 自主跳上/跳下台阶时的凌空收脚层（不画悬空地面影）。 */
const LEGS_HOP: SpriteLayer = Object.freeze({
  x: 7,
  y: 24,
  rows: [".oo..oo.", ".oo..oo."],
});

const LEGS_WALK_0: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: [".oo...oo..", ".oo.......", "dddddddddd"],
});

const LEGS_WALK_1: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: ["..oo...oo.", ".......oo.", "dddddddddd"],
});

/** 坐边晃脚：臀部下沉贴紧输入器顶边，双脚一前一后轻晃。 */
const LEGS_SIT_0: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: [".oo...oo..", "oo........", "dddddddddd"],
});

const LEGS_SIT_1: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: ["..oo...oo.", "........oo", "dddddddddd"],
});

const LEGS_DANGLE_0: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: [".oo..oo...", "oo..oo...."],
});

const LEGS_DANGLE_1: SpriteLayer = Object.freeze({
  x: 6,
  y: 25,
  rows: ["...oo..oo.", "....oo..oo"],
});

/** 伏案趴睡贴边阴影：与趴睡底边齐平，紧贴输入器或队列顶边。 */
const LEGS_NAP: SpriteLayer = Object.freeze({
  x: 4,
  y: 27,
  rows: ["dddddddddddddd"],
});

/** 头顶状态符号（全正向不翻转）。 */
const SYMBOLS = Object.freeze({
  heart_0: { x: 1, y: 1, rows: [".r.r.", "rrrrr", ".rrr.", "..r.."] },
  heart_1: { x: 1, y: 0, rows: [".r.r.", "rrrrr", ".rrr.", "..r.."] },
  question_0: { x: 1, y: 0, rows: [".yy.", "y..y", "..y.", "....", "..y."] },
  question_1: { x: 1, y: 1, rows: [".yy.", "y..y", "..y.", "....", "..y."] },
  bulb_0: {
    x: 0,
    y: 0,
    rows: ["..y..", ".lll.", "ylwly", ".lll.", "..o.."],
  },
  bulb_1: {
    x: 0,
    y: 0,
    rows: ["y.y.y", ".lll.", "ylwly", "y.l.y", "..o.."],
  },
  sleep_0: { x: 21, y: 7, rows: ["zzz", "..z", ".z.", "zzz"] },
  sleep_1: { x: 21, y: 3, rows: ["zzzz", "...z", "..z.", ".z..", "zzzz"] },
  sweat_0: { x: 2, y: 7, rows: [".b.", "bbb", ".b."] },
  sweat_1: { x: 2, y: 8, rows: [".b.", "bbb", ".b."] },
  anger_0: { x: 0, y: 1, rows: [".r.r.", "rr.rr", ".....", "rr.rr", ".r.r."] },
  anger_1: { x: 0, y: 0, rows: [".r.r.", "rr.rr", ".....", "rr.rr", ".r.r."] },
  stars_0: { x: 1, y: 1, rows: [".y.............y.", "yyy...........yyy", ".y.............y."] },
  stars_1: { x: 2, y: 0, rows: [".y...........y.", "yyy.........yyy", ".y...........y."] },
  spark_0: { x: 1, y: 1, rows: [".y.", "yyy", ".y."] },
  spark_1: { x: 2, y: 0, rows: ["y.y", ".y.", "y.y"] },
}) satisfies Readonly<Record<string, SpriteLayer>>;

/** 纵向偏移辅助，使呼吸、轻跳、坐姿与趴睡复用同一套基础部件。 */
function shift_layer_y(layer: SpriteLayer, dy: number): SpriteLayer {
  return dy === 0 ? layer : { x: layer.x, y: layer.y + dy, rows: layer.rows };
}

/** 按当前帧状态拼装有序绘制层，导出供单元测试验证边界与色键合法性。 */
export function resolve_mascot_layers(frame: MascotFrame): readonly SpriteLayer[] {
  const fast = Math.floor(frame.tick / 2) % 2; // 200ms 急促两拍相位
  const mid = Math.floor(frame.tick / 3) % 2; // 300ms 常规两拍相位
  const slow = Math.floor(frame.tick / 5) % 2; // 500ms 舒缓呼吸相位

  let body_dy = 0;
  let head_dy = 0;
  let head: SpriteLayer = slow === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
  let face: SpriteLayer = FACE_OPEN;
  let torso: SpriteLayer = TORSO_SAILOR;
  let arms: SpriteLayer = ARMS_REST;
  let legs: SpriteLayer = LEGS_STAND;
  let symbol: SpriteLayer | null = null;

  switch (frame.pose) {
    case "dragging":
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      arms = ARMS_SPREAD;
      legs = fast === 0 ? LEGS_DANGLE_0 : LEGS_DANGLE_1;
      break;
    case "dizzy":
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      face = fast === 0 ? FACE_DIZZY_0 : FACE_DIZZY_1;
      arms = ARMS_SPREAD;
      symbol = fast === 0 ? SYMBOLS.stars_0 : SYMBOLS.stars_1;
      break;
    case "pout":
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      face = FACE_POUT;
      arms = ARMS_POUT;
      legs = fast === 0 ? LEGS_STAND : LEGS_WALK_0;
      symbol = mid === 0 ? SYMBOLS.anger_0 : SYMBOLS.anger_1;
      break;
    case "happy":
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      face = FACE_HAPPY;
      arms = ARMS_CHEER;
      if (fast === 1) {
        body_dy = -1;
        legs = LEGS_JUMP;
      }
      symbol = mid === 0 ? SYMBOLS.heart_0 : SYMBOLS.heart_1;
      break;
    case "attention":
      head = mid === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      arms = mid === 0 ? ARMS_WAVE_0 : ARMS_WAVE_1;
      symbol = mid === 0 ? SYMBOLS.question_0 : SYMBOLS.question_1;
      break;
    case "batch_working":
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      arms = fast === 0 ? ARMS_BUSY_0 : ARMS_BUSY_1;
      legs = fast === 0 ? LEGS_STAND : LEGS_WALK_0; // 原位赶工时轻踏节拍，打破下半身僵直
      symbol = fast === 0 ? SYMBOLS.spark_0 : SYMBOLS.spark_1;
      break;
    case "working": {
      // 每 300ms 一拍、4 拍单向循环（1.2s）：静读两拍 → 右页掀角 → 翻页过脊，避免 2 帧往复抽动。
      const book_step = Math.floor(frame.tick / 3) % 4;
      arms = book_step === 2 ? ARMS_BOOK_LIFT : book_step === 3 ? ARMS_BOOK_TURN : ARMS_BOOK_OPEN;
      symbol = slow === 0 ? SYMBOLS.bulb_0 : SYMBOLS.bulb_1;
      break;
    }
    case "error":
      head = HEAD_BASE_0;
      head_dy = 1;
      face = FACE_ERROR;
      symbol = mid === 0 ? SYMBOLS.sweat_0 : SYMBOLS.sweat_1;
      break;
    case "sleep":
      head = mid === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      head_dy = mid === 0 ? 7 : 6;
      face = FACE_SLEEP;
      torso = TORSO_NAP;
      arms = ARMS_NAP;
      legs = LEGS_NAP;
      symbol = mid === 0 ? SYMBOLS.sleep_0 : SYMBOLS.sleep_1;
      break;
    case "yawn":
      face = FACE_YAWN;
      arms = ARMS_STRETCH;
      break;
    case "idle":
      break;
  }

  // 自主跳上/跳下台阶时保持上身情绪与道具，仅将下半身切为凌空收脚层。
  const supports_stance =
    frame.pose === "idle" || frame.pose === "working" || frame.pose === "batch_working";
  if (frame.stance === "jump" && frame.pose !== "dragging" && frame.pose !== "sleep") {
    body_dy = -1;
    legs = LEGS_HOP;
  } else if (supports_stance) {
    if (frame.stance === "sit") {
      body_dy = 1;
      const sit_phase = frame.pose === "batch_working" ? fast : slow;
      legs = sit_phase === 0 ? LEGS_SIT_0 : LEGS_SIT_1;
    } else if (frame.stance === "walk") {
      head = fast === 0 ? HEAD_BASE_0 : HEAD_BASE_1;
      legs = fast === 0 ? LEGS_WALK_0 : LEGS_WALK_1;
    }
  }

  // 常规睁眼姿态在眨眼节拍叠加眨眼层，保持自然呼吸感。
  if (frame.blink && supports_stance) {
    face = FACE_BLINK;
  }

  const safe_head_dy = Math.max(0, body_dy + head_dy); // 轻跳时头顶呆毛不得越出 0 行上界

  const layers: SpriteLayer[] = [
    legs,
    shift_layer_y(torso, body_dy),
    shift_layer_y(head, safe_head_dy),
    shift_layer_y(face, safe_head_dy),
    shift_layer_y(arms, body_dy),
  ];
  if (symbol !== null) {
    layers.push(symbol);
  }
  return layers;
}

/** 逐格绘制像素矩阵，合并同色横向像素减少 Canvas fillRect 次数。 */
function paint_rows(
  ctx: CanvasRenderingContext2D,
  rows: readonly string[],
  offset_x: number,
  offset_y: number,
  palette: Palette,
): void {
  const px = MASCOT_PIXEL_SIZE;
  for (let ry = 0; ry < rows.length; ry++) {
    const row = rows[ry];
    if (row === undefined) continue;
    let rx = 0;
    while (rx < row.length) {
      const ch = row[rx];
      const color = ch ? palette[ch] : undefined; // 透明占位符（"."、" "）不在色板中，直接跳过
      if (!color) {
        rx++;
        continue;
      }
      let span = 1;
      while (rx + span < row.length && row[rx + span] === ch) {
        span++;
      }
      ctx.fillStyle = color;
      ctx.fillRect((offset_x + rx) * px, (offset_y + ry) * px, span * px, px);
      rx += span;
    }
  }
}

/** 绘制灵瓜娘当前帧到 2D Canvas（调用方负责 DPR 缩放，右侧高马尾永久正向）。 */
export function draw_lingua_mascot(
  ctx: CanvasRenderingContext2D,
  frame: MascotFrame,
  theme: MascotTheme,
): void {
  const palette = MASCOT_PALETTES[theme];
  const size = MASCOT_CANVAS_CSS_SIZE;
  ctx.clearRect(0, 0, size, size);
  ctx.imageSmoothingEnabled = false;

  ctx.save();
  // 落地回弹以脚底中点为锚点做轻微压扁，避免脚底脱离输入器顶边。
  if (frame.bouncing && frame.pose !== "dragging") {
    ctx.translate(size / 2, size);
    ctx.scale(1.06, 0.94);
    ctx.translate(-size / 2, -size);
  }
  const layers = resolve_mascot_layers(frame);
  for (const layer of layers) {
    paint_rows(ctx, layer.rows, layer.x, layer.y, palette);
  }
  ctx.restore();
}
