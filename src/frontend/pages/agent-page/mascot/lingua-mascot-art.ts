const MASCOT_GRID_SIZE = 28;
const MASCOT_PIXEL_SIZE = 2;
export const MASCOT_CANVAS_CSS_SIZE = MASCOT_GRID_SIZE * MASCOT_PIXEL_SIZE;
export type MascotTheme = "light" | "dark";
export type SpriteLayer = Readonly<{ x: number; y: number; rows: readonly string[] }>;

// 保留项目里的发色、肤色与衣料色阶，赤瞳与发结共用高光。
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
  R: "#961537",
  r: "#d32149",
  // 爱心之后的两点星光保留原本的金色，纸张和其它道具单独适配暗色。
  L: "#ffde7b",
  Y: "#e58b38",
  l: "#ffda60",
  y: "#d98129",
  f: "#fff6b6",
  B: "#427e9d",
  i: "#68c3df",
  I: "#c8f7ff",
  g: "#877fae",
  // 木质背板、书封和金属夹。
  G: "#995639",
  A: "#e7a053",
  F: "#ffd581",
  e: "#b74943",
  E: "#7e2c3a",
  d: "#9693af",
  m: "#ff5573",
  H: "#ff9eae",
  h: "#ff4b68",
  j: "#ffabb1",
  u: "#35334d",
  U: "#57526f",
  v: "#262139",
  D: "rgba(71,35,60,.14)",
};
const dark: typeof light = {
  ...light,
  o: "#532c46",
  u: "#53516d",
  U: "#827d9e",
  v: "#383248",
  w: "#fcf8fc",
  a: "#f6e8ee",
  g: "#bfb5e6",
  y: "#f9a34b",
  B: "#64a2bc",
  r: "#ed3255",
  R: "#ac1e43",
  D: "rgba(0,0,0,.34)",
};
const MASCOT_PALETTES: Readonly<Record<MascotTheme, Readonly<Record<string, string>>>> = {
  light,
  dark,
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

export type SpritePair = readonly [SpriteLayer, SpriteLayer];

/** 左右按画面上的顺序排列。 */
function pair(part: SpriteLayer): SpritePair {
  return [part, mirror(part)];
}

export const SHADOW = layer(8, 27, "DDDDDDDDDDDD");
export const SMALL_SHADOW = layer(10, 27, "DDDDDDDD");
export const SEAT_SHADOW = layer(7, 24, "DDDDDDDDDDDDDD");
// 坐下仍用同一张画布。按两条支撑线之差下移，给垂在台阶下的脚留出空间。
export const SEAT_OFFSET_PX = (SHADOW.y - SEAT_SHADOW.y) * MASCOT_PIXEL_SIZE;

export const UNIFORM = {
  collar: layer(
    8,
    17,
    ".oooooooooo.",
    "ouwwussuuwwuo",
    "ouUwwuuwwUuo",
    ".ouUwrrwUuo.",
    "..ourhrrou..",
    "..ouRrrRuo..",
    "..oouUUuoo..",
  ),
  bow: layer(11, 20, "ro.or", "hrhrh", "oRrRo", ".r.r."),
  skirt: layer(8, 21, ".oUuUuuUuuo.", "oUvuUuuUuvUo", "ovuvuvvuvuvo"),
  seated: layer(7, 21, "..ooUuuuuUoo..", ".oUuUuUuUuuUo.", "oUvuvuUuvuvuUo", "oovvvvvvvvvvoo"),
  prone: layer(5, 24, "..oouuuuuuuuuuuoo.", ".oUUUuuwrrwuUUUUoo", "oUUuuvvvvvvvvuuUUo"),
} as const;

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
} as const;

// 发结和马尾根部是一块连续的像素。只有下半束摆动，发梢与侧脸留出空隙。
export const BOW = layer(
  18,
  4,
  "...oo....",
  "..ohrooo.",
  ".ohrrRaao",
  ".orrbawwo",
  "..bohrbwo",
  "..aorrRwo",
  "..waorbao",
);
export const TAIL_END = {
  down: layer(22, 11, "bRawo.", ".obwo.", ".obwo.", ".oawo.", "..oawo", "...obo", "....oo"),
  inward: layer(22, 11, "bRawo.", ".obwo.", ".obwo.", ".oawo.", "..obo.", "...oo."),
  outward: layer(22, 11, "bRawo.", ".obwo.", ".obwo.", ".obawo", "..oawo", "...ooo"),
  trailing: layer(22, 11, "bRawo", ".obwo", ".oawo", ".oawo", ".obwo", "..owo", "...oo"),
  lifted: layer(22, 11, "bRawo", ".obwo", ".oawo", "..owo", "...oo"),
} as const;

export const CURL = {
  down: layer(11, 1, "....oooo", "..oowwwwo", ".ow.....o", "..a"),
  swing: layer(11, 1, ".....ooo", "...oowwwo", "..ow....o", "..a"),
  up: layer(11, 1, "...ooo", "..oawwo", ".ow...o", "..a"),
  flat: layer(11, 3, "..oooooo", ".oawwwwo", "..a...o."),
} as const;

export const BLUSH = {
  normal: layer(7, 15, "qpp........ppq"),
  tilted: layer(7, 15, "...........ppq", "qpp..........."),
  shy: layer(7, 15, "qpqp......pqpq", ".tq........qt."),
  rosy: layer(7, 15, "qptp......ptpq", ".qp........pq."),
} as const;

export const EYES = {
  open: layer(7, 11, "okkk.....kkko", ".kwR.....kwR.", ".Rkr.....Rkr.", ".rhj.....rhj."),
  half: layer(7, 12, "okkk.....kkko", ".Rkr.....Rkr.", ".rhj.....rhj."),
  blink: layer(7, 12, "o...........o", ".kkk.....kkk."),
  closed: layer(8, 13, "ooo.....ooo"),
  down: layer(7, 12, "okkk.....kkko", ".Rwr.....Rwr.", ".rhr.....rhr."),
  shy: layer(8, 12, ".o.......o.", "o.o.....o.o"),
  squeeze: layer(8, 12, "o.........o", ".o.......o.", "o.........o"),
  bright: layer(7, 11, "okkk.....kkko", ".kwR.....kwR.", ".Rkr.....Rkr.", ".rwh.....rwh."),
  happy: layer(8, 12, "soos...soos", "osso...osso"),
  angry: layer(8, 12, "oo.......oo", ".Rk.....kR."),
  sad: layer(7, 11, "..n.......n..", ".n.........n.", ".ooo.....ooo."),
  curious: layer(
    7,
    11,
    ".........kkko",
    "okkk.....kwR.",
    ".kwR.....Rkr.",
    ".Rkr.....rhj.",
    ".rhj.........",
  ),
  curious_closed: layer(8, 13, "........ooo", "ooo........"),
  drowsy: layer(7, 12, ".kkk.....kkk.", ".Rrh.....Rrh."),
  dizzy: layer(8, 12, "oso.....oso", "sos.....sos", "oso.....oso"),
} as const;

export const MOUTH = {
  smile: layer(13, 15, "nn"),
  grin: layer(12, 15, "n..n", ".nn."),
  shy: layer(12, 15, "n..n", ".rh."),
  laugh: layer(12, 15, "orro", ".hh."),
  round: layer(13, 15, "oo", "hp"),
  pout: layer(13, 15, "oo"),
  sob: layer(12, 15, ".nn.", "n..n"),
  yawn: layer(12, 14, ".oo.", "orRo", ".hh."),
} as const;

// 站、走、跳共用直鞋尖，水平朝向只决定步子，不再向外翻脚。
export const FEET = pair(layer(10, 23, "oto", "owo", "oUo", "ooo"));
export const SITTING_FEET = {
  rest: pair({ ...FEET[0], y: SEAT_SHADOW.y }),
  kick: pair(layer(9, SEAT_SHADOW.y, ".oto", ".owo", "oUUo", "ooo.")),
} as const;

const rest = pair(layer(6, 18, "..oo", ".oUu", ".oUu", "oUuo", "owwo", "osso", ".oo."));
const inward = pair(layer(6, 18, "..oo.", ".oUu.", "oUUu.", "oUuwo", ".owso", "..oo."));
const upper = pair(layer(7, 18, "..oo", ".oUu", "oUUu", "oUuo", ".oo."));
const spread = pair(layer(3, 18, ".oo..oo", "ossoouu", "otwwUUu", ".oowUuo", "...ooo."));
const forward = pair(layer(7, 18, "..oo..", ".oUu..", "oUUuo.", "ouUww.", ".owsso", "..ooo."));
const back = pair(
  layer(4, 18, "....oo", "...oUu", "..oUuu", ".oUuwo", "owwwo.", "osso..", ".oo..."),
);

export const ARMS = {
  rest,
  idle: [rest[0], inward[1]],
  inward,
  lap: pair(layer(7, 18, "..oo...", ".oUu...", "oUUuo..", "ouuwwwo", ".ouwsso", "..ootoo")),
  reach_left: [back[0], forward[1]],
  reach_right: [forward[0], back[1]],
  spread,
  snuggle: pair(layer(7, 18, "..oo...", ".oUuoo.", "oUUosso", "oUuwsto", ".owwoo.", "..oo...")),
  hug: pair(layer(7, 18, "...ooo.", ".oossto", "oUowsso", "oUuwwo.", ".oUUo..", "..oo...")),
  touch: pair(layer(7, 18, "..ooo..", ".ossto.", "oUwssto", "oUuwwon", ".oUUoo.", "..oo...")),
  tight: pair(layer(6, 17, "..ooo", ".osso", "ossto", "owwwo", ".oUuo", "..oo.")),
  cheer: pair(layer(5, 17, ".oo..", "osso.", "otsto", ".owwo", ".oUUo", "..ooo")),
  raised: pair(layer(5, 16, ".oo..", "osso.", "osto.", "owwwo", ".oUUo", "..ooo")),
  folded: pair(layer(7, 19, ".oUUuUu", ".ouwwss", "oUUuwst", ".oooooo")),
  chin: [
    layer(6, 16, "....oo.", "...osso", "...osto", "..owwo.", ".oUUuo.", "oUUuo..", ".ooo..."),
    inward[1],
  ],
  fists: pair(layer(6, 17, "..oo.", ".osso", "ossso", "owwwo", "oUUuo", ".ooo.")),
  book: upper,
  tea: pair(layer(6, 18, "..oo.", ".oUuo", "oUUuo", "ouuUo", "oUUo.", ".oo..")),
  inspect: [rest[0], upper[1]],
  half_raise: [
    layer(7, 17, "...oo..", "..osso.", ".ossto.", ".owwo..", "oUUuo..", "ouuo...", ".oo...."),
    rest[1],
  ],
  yawn: [
    layer(
      7,
      15,
      ".....ooo",
      "....osso",
      "...ossto",
      "...owwo.",
      "..oUUuo.",
      ".oUUuo..",
      ".ouuo...",
      "..oo....",
    ),
    spread[1],
  ],
  sleep: pair(layer(6, 23, "..oooo..", ".owssso.", "oUwsstto", "ouwoooo.")),
  dizzy: pair(layer(5, 23, "..ooo...", ".osssoww", "osssstww", "oooooouo")),
} as const satisfies Readonly<Record<string, SpritePair>>;

export const BOOK = {
  cover: layer(
    5,
    17,
    ".oooo........oooo.",
    "oawwwoo....oowwwao",
    "oEEeawwoooowwaeEEo",
    "oEeleEawwwwaEeleEo",
    "oEeeeeeEooEeeeeeEo",
    ".oEeeyeeooeeyeeEo.",
    ".oooEeeeooeeeEooo.",
    "....oooo..oooo....",
  ),
  hands: pair(layer(4, 19, "..o..", ".osso", "ostto", "ouwwo", ".oUuo", "..oo.")),
  grip: layer(14, 17, ".oo..", "osso.", "otwwo", ".oUuo", "..ouuo", "...oo."),
  pages: [
    layer(14, 16, "..ooo", ".owao", "owo.."),
    layer(13, 15, "..ooo", ".owao", "owao.", "owo.."),
    layer(12, 15, ".oo.", "owbo", "owbo", ".owo"),
    layer(9, 15, ".ooo.", "oawo.", ".owao", "..owo"),
    layer(7, 16, "oooo.", "oawwo", "...ow"),
  ],
} as const;

// 纸面朝向灵瓜娘。背板的上缘在夹扣两侧削角，右侧只露出中段纸边。
export const WRITE = {
  sleeve: layer(
    11,
    18,
    "......ooo.",
    ".....oUUuo",
    "...ooUUUuo",
    "..oUUuuUuo",
    ".oUuuuuuo.",
    "..oooooo..",
  ),
  hand: layer(10, 18, "..ooo..", ".ossto.", "osstww.", ".owwUuo", "..oooo."),
  pencil: layer(8, 16, ".....oBo", "....oio.", "...oBi..", "..oy....", ".oy.....", "o......."),
  board: layer(
    2,
    14,
    "...oooo....",
    "..odwwdo...",
    ".oFBddBGo..",
    "oFFABBFAGo.",
    "oGFAAAAGco.",
    "oGAAAAAGbo.",
    ".oFAAAAGbo.",
    ".oAAAAAGco.",
    ".oGAAAAGGo.",
    "..oAAAGGo..",
    "..oooooo...",
  ),
  support: layer(
    2,
    20,
    ".oo......",
    "osso.....",
    "ottoo....",
    ".owwUUooo",
    "..oUuuuoo",
    "...oooo..",
  ),
} as const;

export const TEA = {
  cup: layer(
    10,
    20,
    "oooooooo..",
    "owyyyywoo.",
    "owrwrwowo.",
    "owwrwawoo.",
    ".oawwao...",
    "..oooo....",
  ),
  hands: pair(layer(7, 21, ".ooo", ".oss", "ouwwo", "ooo.")),
  steam: [
    layer(15, 16, ".b", "b.", ".c"),
    layer(15, 16, "b.", ".c", "b."),
    layer(15, 16, ".c", "b."),
  ],
} as const;

export const INSPECT = {
  glass: layer(
    14,
    9,
    "..ooooo..",
    ".oIfIIio.",
    "oIffIIIio",
    "ofIIIIiio",
    "oIIIIiiio",
    "oIIIiiiio",
    ".oIiiibo.",
    "..oiiioo.",
    "...ooooyo",
    ".......oo",
  ),
  eye: layer(
    14,
    9,
    "..ooooo..",
    ".oIfIIio.",
    "ofkkkkkio",
    "oIkwRrkio",
    "oRwwkrrio",
    "oIrkrhrio",
    ".ohjhwio.",
    "..oiiioo.",
    "...ooooyo",
    ".......oo",
  ),
  closed: layer(
    14,
    9,
    "..ooooo..",
    ".oIfIIio.",
    "offIIIIio",
    "ofIIIIiio",
    "oIoooooio",
    "oIIIiiiio",
    ".oIiiibo.",
    "..oiiioo.",
    "...ooooyo",
    ".......oo",
  ),
  grip: layer(18, 18, "..oyo.", ".ossto", ".otwwo", "oUUuo.", ".ooo.."),
} as const;

export const SIGNS = {
  heart: layer(1, 4, ".rr.rr.", "rHmrrmr", "rmmmmmr", ".rmmmr.", "..rmr..", "...r..."),
  spark: layer(1, 5, ".L.", "LYL", ".L."),
  glint: layer(6, 2, "L"),
  anger: layer(1, 2, "..r.r..", ".rr.rr.", ".......", ".rr.rr.", "..r.r.."),
  puff: layer(2, 2, ".r.r.", "r...r", ".....", "r...r", ".r.r."),
  question: layer(1, 1, ".yyy.", "yf.ly", "...ly", "..yy.", "..y..", ".....", "..y.."),
  drop: layer(2, 8, ".B.", "BiB", "BIB", ".B."),
  sleep: layer(2, 9, "ggg", "..g", ".g.", "ggg"),
  deep_sleep: layer(6, 3, "gggg", "...g", "..g.", ".g..", "gggg"),
  star: layer(7, 5, ".y.", "yfy", ".y."),
  glimmer: layer(8, 6, "l"),
} as const;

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
