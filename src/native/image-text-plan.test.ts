import { expect, it } from "vitest";
import type { ImageTextRegion } from "../shared/image-text";
import { plan_image_text, type MeasuredSegments } from "./image-text-plan";

type SegmentKind = MeasuredSegments["kinds"][number];

/** 轻量离线测距替身：横排按西文词与空格切分，竖排按字素切分，输出 em 单位宽。 */
function measure_text(text: string, vertical: boolean): MeasuredSegments {
  const segments: string[] = [];
  const kinds: SegmentKind[] = [];
  const widths: number[] = [];
  const lines = text.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    if (lineIndex > 0) {
      segments.push("\n");
      kinds.push("hard-break");
      widths.push(0);
    }
    const line = lines[lineIndex]!;
    let cursor = 0;
    while (cursor < line.length) {
      if (line[cursor] === " ") {
        let end = cursor;
        while (end < line.length && line[end] === " ") end++;
        segments.push(line.slice(cursor, end));
        kinds.push("space");
        widths.push((end - cursor) * (vertical ? 0.5 : 0.35));
        cursor = end;
        continue;
      }
      if (!vertical && /[A-Za-z0-9'-]/u.test(line[cursor]!)) {
        let end = cursor;
        while (end < line.length && /[A-Za-z0-9'-.,!?;:]/u.test(line[end]!)) end++;
        const word = line.slice(cursor, end);
        segments.push(word);
        kinds.push("text");
        widths.push(word.length * 0.55);
        cursor = end;
        continue;
      }
      const char = line[cursor]!;
      segments.push(char);
      kinds.push("text");
      widths.push(vertical ? 1 : char.charCodeAt(0) < 128 ? 0.55 : 1);
      cursor++;
    }
  }
  return { segments, kinds, widths };
}

/** 按像素回调构建 Float32 距离场。 */
function make_distance(
  width: number,
  height: number,
  distanceAt: (x: number, y: number) => number,
): Float32Array {
  const distance = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      distance[y * width + x] = distanceAt(x, y);
    }
  }
  return distance;
}

/** 构建轴对齐矩形气泡的距离场。 */
function rect_distance(width: number, height: number): Float32Array {
  return make_distance(width, height, (x, y) => Math.min(x + 1, y + 1, width - x, height - y));
}

/** 构建轴对齐椭圆气泡的距离场。 */
function ellipse_distance(width: number, height: number): Float32Array {
  const rx = width / 2 - 1;
  const ry = height / 2 - 1;
  return make_distance(width, height, (x, y) => {
    const radius = Math.hypot((x + 0.5 - width / 2) / rx, (y + 0.5 - height / 2) / ry);
    return radius <= 1 ? Math.max(1, (1 - radius) * Math.min(rx, ry)) : 0;
  });
}

/** 构造用于离线规划测试的最小区域对象。 */
function make_region(
  direction: ImageTextRegion["direction"],
  text: string,
  width: number,
  height: number,
  fontSize?: number,
  kind: ImageTextRegion["kind"] = "bubble",
): ImageTextRegion {
  return {
    regionId: "r1",
    kind,
    text,
    direction,
    textColor: [0, 0, 0],
    size: [width, height],
    distance: "",
    ...(fontSize === undefined ? {} : { fontSize }),
  };
}

/** 将排版结果的行片段还原为纯文本数组。 */
function line_texts(planned: NonNullable<ReturnType<typeof plan_image_text>>): string[] {
  return planned.lines.map((line) => line.parts.map((part) => part.text).join(""));
}

it("高瘦竖椭圆中的非 CJK 文本自动转横排折行，不因行宽极差或单字母词退化成单行小字", () => {
  const narrowLatin = plan_image_text(
    make_region("vertical-rl", "Girls like that actually come to convenience stores?", 116, 216),
    ellipse_distance(116, 216),
    new Map(),
    measure_text,
  );
  expect(narrowLatin).toBeDefined();
  expect(narrowLatin!.direction).toBe("horizontal-tb");
  expect(narrowLatin!.lines.length).toBeGreaterThanOrEqual(3);
  expect(narrowLatin!.fontSize).toBeGreaterThanOrEqual(12);

  const latinShortWord = plan_image_text(
    make_region("vertical-rl", "A HUMAN BEING WITH NO RIGHTS!!!", 160, 280),
    ellipse_distance(160, 280),
    new Map(),
    measure_text,
  );
  expect(latinShortWord).toBeDefined();
  expect(latinShortWord!.direction).toBe("horizontal-tb");
  expect(latinShortWord!.lines.length).toBeGreaterThanOrEqual(3);
  expect(latinShortWord!.fontSize).toBeGreaterThanOrEqual(16);
});

it("竖排规则泡保持列顶对齐，窄斜长泡允许错顶兜底，短词不腰斩且多行优先按词界与标点折行", () => {
  const round = plan_image_text(
    make_region("vertical-rl", "我不会因此就讨厌你的", 100, 104),
    ellipse_distance(100, 104),
    new Map(),
    measure_text,
  );
  expect(round).toBeDefined();
  expect(round!.lines.length).toBeGreaterThan(1);
  expect(new Set(round!.lines.map((line) => line.inlineStart)).size).toBe(1);
  expect(line_texts(round!).every((line) => line.length > 1)).toBe(true);

  const rad = (45 * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const slopedDistance = make_distance(240, 320, (x, y) => {
    const dx = x + 0.5 - 120;
    const dy = y + 0.5 - 160;
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    const radius = Math.hypot(u / 60, v / 180);
    return radius <= 1 ? Math.max(1, (1 - radius) * 60) : 0;
  });
  const sloped = plan_image_text(
    make_region("vertical-rl", "因为当时没能狠下心离开那间房间才酿成现在这个局面", 240, 320),
    slopedDistance,
    new Map(),
    measure_text,
  );
  expect(sloped).toBeDefined();
  expect(sloped!.lines.length).toBeGreaterThanOrEqual(3);
  expect(new Set(sloped!.lines.map((line) => line.inlineStart)).size).toBeGreaterThan(1);

  // 短词圆泡保持完整单列，不为了微幅涨字号把「对不起」拦腰劈出单字列。
  const shortCjkRound = plan_image_text(
    make_region("vertical-rl", "对不起……", 139, 174),
    ellipse_distance(139, 174),
    new Map(),
    measure_text,
  );
  expect(shortCjkRound).toBeDefined();
  expect(line_texts(shortCjkRound!)).toEqual(["对不起︙︙"]);

  // 多列竖排优先在标点与词界处折行，避免把「禁止」「等等」「现在」拦腰切断。
  const wordBoundary = plan_image_text(
    make_region("vertical-rl", "但是等等!? 真的是现在吗!?", 156, 210),
    ellipse_distance(156, 210),
    new Map(),
    measure_text,
  );
  expect(wordBoundary).toBeDefined();
  expect(line_texts(wordBoundary!)).toEqual(["但是等等!?", "真的是", "现在吗!?"]);

  // 横排扁椭圆含行间视觉面积与均衡仲裁，不因同字号墨水面积相等而锁死 2 行扁平布局。
  const wideOval = plan_image_text(
    make_region("horizontal-tb", "这比赛来得正好！而且我还有整整一天可以准备……", 368, 122),
    ellipse_distance(368, 122),
    new Map(),
    measure_text,
  );
  expect(wideOval).toBeDefined();
  expect(wideOval!.lines.length).toBe(3);
  expect(line_texts(wideOval!)[0]).toBe("这比赛来得正好！");
});

it("竖排标点映射、纵中横分组、显式空行、纯数字方向与固定字号超限处理", () => {
  const manga = plan_image_text(
    make_region("vertical-rl", "水原还没真的「喜欢上」我，…—", 96, 128),
    rect_distance(96, 128),
    new Map(),
    measure_text,
  );
  expect(manga).toBeDefined();
  expect(line_texts(manga!).join("")).toBe("水原还没真的﹁喜欢上﹂我︐︙︱");
  expect(line_texts(manga!).every((line) => (line.match(/[\p{L}\p{N}]/gu) ?? []).length >= 2)).toBe(
    true,
  );

  const splitMarks = plan_image_text(
    make_region("vertical-rl", "甲！！！！", 44, 110, 24),
    rect_distance(44, 110),
    new Map(),
    measure_text,
  );
  expect(splitMarks).toBeDefined();
  const combinedTexts = splitMarks!.lines.flatMap((line) =>
    line.parts.filter((part) => part.combined).map((part) => part.text),
  );
  expect(combinedTexts).toEqual(["！！！", "！"]);

  const numericVertical = plan_image_text(
    make_region("vertical-rl", "355！", 56, 120),
    rect_distance(56, 120),
    new Map(),
    measure_text,
  );
  expect(numericVertical?.direction).toBe("vertical-rl");

  const withBlank = plan_image_text(
    make_region("vertical-rl", "甲乙\n\n丙丁", 120, 120, 20),
    rect_distance(120, 120),
    new Map(),
    measure_text,
  );
  expect(withBlank).toBeDefined();
  expect(line_texts(withBlank!)).toContain("");

  const tooLarge = plan_image_text(
    make_region("vertical-rl", "甲乙\n\n丙丁", 120, 120, 100),
    rect_distance(120, 120),
    new Map(),
    measure_text,
  );
  expect(tooLarge).toBeUndefined();
});

it("非对称凹口气泡通过偏移搜索避开居中空洞完成排布", () => {
  // 上下两块对称可写，正中 y in [55, 105) 挖空，使几何重心恰好落在不可写空洞中央。
  const notchedDistance = make_distance(120, 160, (x, y) => {
    if (y >= 55 && y < 105) return 0;
    const localY = y < 55 ? y : y - 105;
    const localHeight = 55;
    return Math.min(x + 1, localY + 1, 120 - x, localHeight - localY);
  });
  const planned = plan_image_text(
    make_region("horizontal-tb", "避开空洞", 120, 160),
    notchedDistance,
    new Map(),
    measure_text,
  );
  expect(planned).toBeDefined();
  expect(planned!.lines.length).toBeGreaterThanOrEqual(1);
  for (const line of planned!.lines) {
    const insideTop = line.slot.blockStart + planned!.fontSize <= 55;
    const insideBottom = line.slot.blockStart >= 105;
    expect(insideTop || insideBottom).toBe(true);
  }
});

it("无框薄条与高矩形旁白框按容器形态放宽占比与留白，不沿用椭圆小字天花板", () => {
  const bannerText = "突发新闻";
  const bannerDistance = rect_distance(200, 30);
  const bubbleBanner = plan_image_text(
    make_region("horizontal-tb", bannerText, 200, 30, undefined, "bubble"),
    bannerDistance,
    new Map(),
    measure_text,
  );
  const unframedBanner = plan_image_text(
    make_region("horizontal-tb", bannerText, 200, 30, undefined, "unframed"),
    bannerDistance,
    new Map(),
    measure_text,
  );
  expect(bubbleBanner).toBeDefined();
  expect(unframedBanner).toBeDefined();
  expect(unframedBanner!.fontSize).toBeGreaterThan(bubbleBanner!.fontSize);

  // 同面积下矩形旁白框（200×68）比椭圆气泡（226×77）拥有更高目标覆盖率，字号应更饱满。
  const captionText = "全国进入高度戒备，袭击的幕后主使仍不明朗。";
  const rectCaption = plan_image_text(
    make_region("horizontal-tb", captionText, 200, 68, undefined, "bubble"),
    rect_distance(200, 68),
    new Map(),
    measure_text,
  );
  const ovalBubble = plan_image_text(
    make_region("horizontal-tb", captionText, 226, 77, undefined, "bubble"),
    ellipse_distance(226, 77),
    new Map(),
    measure_text,
  );
  expect(rectCaption).toBeDefined();
  expect(ovalBubble).toBeDefined();
  expect(rectCaption!.fontSize).toBeGreaterThan(ovalBubble!.fontSize);
});
