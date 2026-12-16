const MASCOT_GRID_SIZE = 28;
const MASCOT_PIXEL_SIZE = 2;
export const MASCOT_CANVAS_CSS_SIZE = MASCOT_GRID_SIZE * MASCOT_PIXEL_SIZE;
export type MascotTheme = "light" | "dark";
export type SpriteLayer = Readonly<{ x: number; y: number; rows: readonly string[] }>;

// 两套色板共用绯红发饰、瓷白道具与暖色肤色。暗色下单独提亮制服和鞋袜。
const light = {
  o: "#502335",
  n: "#8e5369",
  k: "#391928",
  w: "#fffdfb",
  a: "#faeff3",
  b: "#ead5e1",
  c: "#c69eb5",
  s: "#ffebd9",
  t: "#ffc1b4",
  p: "#ff8293",
  q: "#ffadad",
  r: "#d32149",
  R: "#961537",
  m: "#ff5573",
  h: "#ff9eae",
  u: "#35334d",
  U: "#57526f",
  v: "#262139",
  d: "#dfdbea",
  l: "#ffde7b",
  y: "#e58b38",
  e: "#bf4640", // 红棕书封
  E: "#862d36", // 背光书封
  i: "#7fcadd",
  I: "#d1f3ff",
  B: "#5686a1",
  g: "#9393b7",
  f: "#ffffff",
  D: "rgba(71,35,60,0.14)",
} as const;
const MASCOT_PALETTES: Readonly<Record<MascotTheme, Readonly<Record<string, string>>>> = {
  light,
  dark: {
    ...light,
    o: "#532c46",
    u: "#53516d",
    U: "#827d9e",
    v: "#383248",
    d: "#ded9f3",
    w: "#fcf8fc",
    a: "#f6e8ee",
    r: "#ed3255",
    R: "#ac1e43",
    D: "rgba(0,0,0,0.34)",
    g: "#bdc5ee",
  },
};

/** 素材坐标使用逻辑像素，`.` 表示透明。 */
function layer(x: number, y: number, ...rows: string[]): SpriteLayer {
  return { x, y, rows };
}

// 仅在素材初始化时围绕脚底中心翻转四肢。发型、领结和道具始终保留原本的左右关系。
function mirror(part: SpriteLayer): SpriteLayer {
  const width = Math.max(...part.rows.map((row) => row.length));
  return layer(
    MASCOT_GRID_SIZE - part.x - width,
    part.y,
    ...part.rows.map((row) => Array.from(row.padEnd(width, ".")).reverse().join("")),
  );
}

/** 以左侧素材生成对称的双臂或双腿。 */
function pair(part: SpriteLayer): readonly SpriteLayer[] {
  return [part, mirror(part)];
}

export const SHADOW = layer(8, 27, "DDDDDDDDDDDD");
export const SMALL_SHADOW = layer(10, 27, "DDDDDDDD");
export const SEAT_SHADOW = layer(7, 24, "DDDDDDDDDDDDDD");
// 坐下时以裙摆下沿对齐平台，腿脚留在同一张画布里。
export const SEAT_OFFSET_PX = (SHADOW.y - SEAT_SHADOW.y) * MASCOT_PIXEL_SIZE;

export const UNIFORM = layer(
  8,
  17,
  "..oossttoo..",
  ".oUwoooowUo.",
  ".ouwwUUwwuo.",
  "..uUrmhrUu..",
  ".oUuRrrRuUo.",
  "oUvUruurUuUo",
  "ovuvuvvuvuvo",
);
export const SEATED_UNIFORM = layer(
  7,
  17,
  "...oossttoo...",
  "..oUwoooowUo..",
  "..uwwUuuUwwu..",
  ".oUuUrmhrUuUo.",
  ".oUurRrrRruUo.",
  "oUUuuUuuUuuUUo",
  "oovUuvvvvuUvoo",
);
export const SLEEP_UNIFORM = layer(
  6,
  24,
  "..oouuuuuuuuoo..",
  ".oUuUwrrrwUuuUo.",
  "oUuuuvvvvvvuuuUo",
);

// 刘海与脸颊共用底图，鬓角单独跟随发梢轻摆。
export const HEAD = layer(
  0,
  4,
  "..........ooo.ooo",
  "........oowwwbawwoo",
  "......oowwwwaawwwwwwo",
  ".....owwwwabwwwabwawo",
  "....owwaabawwwactsawo",
  "....owawbawwwbcstcbwao",
  "...owawabaawactsssbwao",
  "...owabsawabcsssssbwao",
  "...owabasabcsssssstbwo",
  "...oabasstssssssssstao",
  "..oabobssssssssssssbao",
  "..oo.oaasssssssssssbwo",
  ".....oabstsssssssstabo",
);
export const LOCKS = {
  down: layer(3, 17, ".oawbottsssssttobo", "owbo....ooooo.oo", ".oo"),
  swing: layer(4, 17, "oawbottsssssttobo", "obo....ooooo.oo", "oo"),
};
export const BOW = layer(
  18,
  4,
  "...oo",
  "..omro",
  ".omrro",
  "..orrRo",
  "...oho",
  "..ormro",
  "..ohmro",
  "..orro",
  "...oro",
  "...oRo",
  "....o",
);
export const CURL = {
  down: layer(11, 1, "....oooo", "..oowwwwo", ".ow.....o", "..a"),
  swing: layer(11, 1, ".....ooo", "...oowwwo", "..ow....o", "..a"),
  up: layer(11, 1, "...ooo", "..oawwo", ".ow...o", "..a"),
};
export const PONYTAIL = layer(
  20,
  5,
  "...ooo",
  "..owwwo",
  ".oawwao",
  ".oabawo",
  "..obawo",
  "..ocbao",
  "..ocbawo",
  "...obawo",
  "....obwo",
  "....obwo",
  "...obawo",
);
export const TAIL_END = {
  down: layer(23, 16, "ocawo", ".obwo", ".oawo", ".obwo", "owbo", ".oo"),
  swing: layer(22, 16, "..oawo", ".oabo", "owbo", ".oo"),
  up: layer(22, 16, ".obawo", "owwbo", "obbo", ".oo"),
  // 向右走时发梢向身后收，向左走时在画布右边界内展开。
  trailing: layer(22, 16, ".obawo", ".oawwo", "owwbo", ".ooo"),
  extended: layer(23, 16, ".obwo", ".oawo", ".obwo", ".obao", ".ooo"),
};
export const BLUSH = layer(7, 15, "qpp........ppq");
export const TILTED_BLUSH = layer(7, 15, "...........ppq", "qpp");
export const EYES = {
  open: layer(7, 11, "okkk.....kkko", ".kfR.....kfR.", ".Rrr.....Rrr.", ".rmh.....rmh."),
  curious: layer(7, 11, ".........kkko", "okkk.....kfR.", ".kfR.....Rrr.", ".Rrr.....rmh.", ".rmh"),
  curious_closed: layer(8, 13, "........ooo", "ooo"),
  left: layer(7, 11, "okkk.....kkko", ".kfR....kfRf.", ".Rrr....Rrrf.", ".rmh....rmh.."),
  right: layer(7, 11, "okkk.....kkko", ".fkfR....kfR.", ".fRrr....Rrr.", "..rmh....rmh."),
  down: layer(7, 12, "okkk.....kkko", ".Rfr.....rfR.", ".rmr.....rmr."),
  closed: layer(8, 13, "ooo.....ooo"),
  happy: layer(8, 12, ".oo.....oo.", "o.........o"),
  mad: layer(8, 12, "oo.......oo", "..o.....o..", "oo.......oo"),
  sad: layer(8, 11, ".o.......o.", "o.........o", "ooo.....ooo"),
  dizzy: layer(8, 12, "o.o.....o.o", ".o.......o.", "o.o.....o.o"),
};
export const MOUTH = {
  smile: layer(13, 15, "nn"),
  round: layer(13, 15, "oo", "mp"),
  grin: layer(12, 15, "o..o", ".oo."),
  laugh: layer(12, 15, "ommo", ".oo."),
  pout: layer(13, 15, "oo"),
};

const LEG = ["oto", "odo", "oUo", "ooo"] as const;
/** 裙摆遮住腿根，各姿势只改变落脚位置。 */
function leg(x: number, y: number): SpriteLayer {
  return { x, y, rows: LEG };
}

export const FEET = {
  stand: pair(leg(10, 23)),
  jump: pair(leg(10, 22)),
  cheer: pair(leg(10, 21)),
};
const knee_y = SEAT_SHADOW.y;
export const SITTING_FEET = {
  rest: [leg(10, knee_y), leg(14, knee_y)],
  left: [leg(10, knee_y - 1), leg(14, knee_y)],
  right: [leg(10, knee_y), leg(14, knee_y - 1)],
};

const sleeve = layer(6, 18, "..oo", ".oUu", ".ouU", ".odd", ".oso", ".oo.");
const far_sleeve = mirror(sleeve);
export const ARMS = {
  rest: [sleeve, far_sleeve],
  sit: pair(layer(7, 18, ".oo...", "oUuU..", "ouUo..", ".ouwwo", "..ossn", "..ooo.")),
  fists: pair(layer(7, 17, ".oo..", "ossso", "ossto", "owwwo", ".oUuo", "..oo.")),
  cheer: pair(layer(4, 16, ".oo...", "osso..", "ossto.", ".owwo.", "..oUuo", "...ooo")),
  spread: pair(layer(4, 18, "....oo", ".ooouU", "osswuu", ".oowUo", "...oo.")),
  cross: pair(layer(7, 19, "..oUuUu", ".ouuwss", "oUuuwst", ".oooooo")),
  sleep: pair(layer(6, 24, ".oooo.", "osssso", "otttto")),
  clasp: pair(layer(7, 18, ".....oo", ".oUossn", "oUuostn", ".ouuwwo", "..oooo.")),
  yawn: [
    far_sleeve,
    layer(8, 16, "....oo.", "...osso", "...osto", "..owwo.", ".oUUo..", ".ouo...", "..o...."),
  ],
};

// 向右行走的一步与换脚。支撑脚贴地，抬脚时鞋底离地一格。
const forward = layer(6, 18, "..oU", ".oUu", "ouuw", "owwo", "osso", ".oo.");
const back = layer(7, 18, ".ou", ".ou", ".uw", ".wo", ".so", ".o.");
const right_steps = [
  {
    legs: [leg(10, 23), leg(15, 23)],
    arms: [forward, mirror(back)],
    rise: 0,
  },
  {
    legs: [leg(11, 22), leg(15, 23)],
    arms: ARMS.rest,
    rise: -1,
  },
  {
    legs: [leg(11, 23), leg(16, 23)],
    arms: [back, mirror(forward)],
    rise: 0,
  },
  {
    legs: [leg(11, 23), leg(15, 22)],
    arms: ARMS.rest,
    rise: -1,
  },
] as const;

export const STEPS = {
  right: right_steps,
  left: right_steps.map(({ legs, arms, rise }) => ({
    legs: legs.map(mirror),
    arms: arms.map(mirror),
    rise,
  })),
};

// 书脊偏在身体左侧，露出领结。双手托住书封下缘，翻动的纸页从封面后方升起。
export const BOOK = {
  held: layer(
    1,
    16,
    "..ooo......oo......",
    ".owwwoo..oowwo.....",
    ".oeeewwoowweeo..oo.",
    ".ooyeeewweEEEo.oUuo",
    "ossnlyeoeEEEoorouuo",
    "otsoeeeoeEEnssouuwo",
    ".ooooeeoeooostwowo.",
    ".....oooo....oooo..",
  ),
  lift: layer(8, 15, "...ooo", "..owwo", ".owwo.", "owo..."),
  turn: layer(7, 15, ".ooo", "owbo", "owbo", ".owo"),
  settle: layer(4, 15, "ooo...", "owwo..", ".owwo.", "...owo"),
};
export const TEA = {
  cup: layer(10, 20, "oooooooo.", "owyyyywo.", "owwwawwoo", "owprpwowo", ".owwawo..", "..oooo..."),
  hands: pair(layer(7, 21, "..oo", ".oss", "ouww", "ooo.")),
  steam: layer(12, 17, "..c", ".b.", "..c"),
  wisp: layer(12, 17, ".c.", "..b", ".c."),
};
export const WRITE = {
  board: layer(
    9,
    19,
    "oooooooooo",
    "oywwwwwwyo",
    "oywbbwwwyo",
    "oywwwwwwyo",
    "oyyyyyyyyo",
    ".oooooooo.",
  ),
  pencil: layer(13, 16, "....oo", "...omo", "..oyo.", ".oly..", "oyo...", "o....."),
  holder: layer(7, 21, "oo.", "oso", "oto", ".o."),
  hand: layer(16, 20, ".oo..", "osso.", "owwUo", ".oUuo", "..oo."),
};
export const INSPECT = {
  glass: layer(
    14,
    10,
    "..oooo..",
    ".oIfIIo.",
    "oIffIIio",
    "ofIIIIio",
    "oIIIIiio",
    "oIIiiiio",
    ".oiiiio.",
    "..ooooo.",
    ".....oyo",
    "......oo",
  ),
  lowered: layer(17, 16, ".oooo.", "oIffIo", "ofIIio", "oIIiio", ".oiio.", "..oy.."),
  hand: layer(18, 18, ".oo.", "osso", "owwo", "oUuo", ".oo."),
};
export const SIGNS = {
  heart: layer(1, 4, ".rr.rr.", "rhmrrmr", "rmmmmmr", ".rmmmr.", "..rmr..", "...r..."),
  sleep: layer(2, 10, "ggg", "..g", ".g.", "ggg"),
  deep_sleep: layer(6, 4, "gggg", "...g", "..g.", ".g..", "gggg"),
  question: layer(1, 1, ".yyy.", "yl.ly", "...ly", "..yy.", "..y..", ".....", "..y.."),
  anger: layer(1, 3, "..r.r..", ".rr.rr.", ".......", ".rr.rr.", "..r.r.."),
  drop: layer(3, 9, ".B.", "BiB", "BIB", ".B."),
  stars: layer(3, 3, ".y...y.", "yly.yly", ".y...y."),
  spark: layer(1, 5, ".l.", "lyl", ".l."),
  glint: layer(6, 2, "l"),
};

/** 按遮挡顺序绘制图层。同色相邻像素共用一次 `fillRect`，缩放由调用方按设备像素比设置。 */
export function draw_lingua_mascot(
  ctx: Pick<CanvasRenderingContext2D, "clearRect" | "fillStyle" | "fillRect">,
  layers: readonly SpriteLayer[],
  theme: MascotTheme,
): void {
  const palette = MASCOT_PALETTES[theme];
  const px = MASCOT_PIXEL_SIZE;
  ctx.clearRect(0, 0, MASCOT_CANVAS_CSS_SIZE, MASCOT_CANVAS_CSS_SIZE);
  for (const { x, y, rows } of layers) {
    for (const [dy, row] of rows.entries()) {
      for (let start = 0; start < row.length;) {
        const key = row[start]!;
        let end = start + 1;
        while (row[end] === key) end++;
        if (key !== ".") {
          ctx.fillStyle = palette[key]!;
          ctx.fillRect((x + start) * px, (y + dy) * px, (end - start) * px, px);
        }
        start = end;
      }
    }
  }
}
