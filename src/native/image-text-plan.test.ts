import { expect, it } from "vitest";
import type { ImageTextRegion } from "../shared/image-text";
import { plan_image_text, type MeasuredSegments } from "./image-text-plan";

/** 用固定字宽隔离浏览器字体差异，保留词界和显式换行。 */
function measure_text(text: string, vertical: boolean): MeasuredSegments {
  const segments: string[] = [];
  const kinds: Array<MeasuredSegments["kinds"][number]> = [];
  const widths: number[] = [];
  for (const [lineIdx, line] of text.split("\n").entries()) {
    if (lineIdx > 0) {
      segments.push("\n");
      kinds.push("hard-break");
      widths.push(0);
    }
    for (let i = 0; i < line.length;) {
      if (line[i] === " ") {
        let end = i;
        while (end < line.length && line[end] === " ") end++;
        segments.push(line.slice(i, end));
        kinds.push("space");
        widths.push((end - i) * (vertical ? 0.5 : 0.35));
        i = end;
      } else if (!vertical && /[A-Za-z0-9'-]/u.test(line[i]!)) {
        let end = i;
        while (end < line.length && /[A-Za-z0-9'-.,!?;:]/u.test(line[end]!)) end++;
        const word = line.slice(i, end);
        segments.push(word);
        kinds.push("text");
        widths.push(word.length * 0.55);
        i = end;
      } else {
        const ch = line[i++]!;
        segments.push(ch);
        kinds.push("text");
        widths.push(vertical ? 1 : ch.charCodeAt(0) < 128 ? 0.55 : 1);
      }
    }
  }
  return { segments, kinds, widths };
}

/** 构造排版器读取的逐像素距离场。 */
function make_distance(
  width: number,
  height: number,
  at: (x: number, y: number) => number,
): Float32Array {
  const d = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) d[y * width + x] = at(x, y);
  return d;
}

/** 构造矩形区域的逐像素到边距离场。 */
const rect_distance = (w: number, h: number) =>
  make_distance(w, h, (x, y) => Math.min(x + 1, y + 1, w - x, h - y));

/** 构造椭圆区域的近似内接距离场（外部为 0）。 */
const ellipse_distance = (w: number, h: number) => {
  const rx = w / 2 - 1;
  const ry = h / 2 - 1;
  return make_distance(w, h, (x, y) => {
    const r = Math.hypot((x + 0.5 - w / 2) / rx, (y + 0.5 - h / 2) / ry);
    return r <= 1 ? Math.max(1, (1 - r) * Math.min(rx, ry)) : 0;
  });
};

/** 共用区域默认值，用例只指定影响排版的输入。 */
function plan(
  direction: ImageTextRegion["direction"],
  text: string,
  width: number,
  height: number,
  distance: Float32Array,
  options: Pick<ImageTextRegion, "fontSize" | "angle" | "align"> & {
    kind?: ImageTextRegion["kind"];
  } = {},
) {
  return plan_image_text(
    {
      regionId: "r1",
      kind: "bubble",
      text,
      direction,
      textColor: [0, 0, 0],
      size: [width, height],
      distance: "",
      ...options,
    },
    distance,
    new Map(),
    measure_text,
  );
}

/** 将排版结果各行片段拼接为纯文本数组，便于断言断行与标点转换。 */
const texts = (planned: NonNullable<ReturnType<typeof plan_image_text>>) =>
  planned.lines.map((line) => line.parts.map((p) => p.text).join(""));

it("高瘦泡非 CJK 自动转横排折行，规则/斜泡/短词/扁泡按词界与均衡折行", () => {
  const latin = plan(
    "vertical-rl",
    "Girls like that actually come to convenience stores?",
    116,
    216,
    ellipse_distance(116, 216),
  )!;
  expect(latin.direction).toBe("horizontal-tb");
  expect(latin.lines.length).toBeGreaterThanOrEqual(3);
  expect(latin.fontSize).toBeGreaterThanOrEqual(12);

  // 规则圆泡列顶对齐；短词不腰斩；多列按词界标点折行。
  const round = plan("vertical-rl", "我不会因此就讨厌你的", 100, 104, ellipse_distance(100, 104))!;
  expect(new Set(round.lines.map((l) => l.inlineStart)).size).toBe(1);
  expect(texts(round).every((l) => l.length > 1)).toBe(true);

  expect(texts(plan("vertical-rl", "对不起……", 139, 174, ellipse_distance(139, 174))!)).toEqual([
    "对不起︙︙",
  ]);
  expect(
    texts(plan("vertical-rl", "但是等等!? 真的是现在吗!?", 156, 210, ellipse_distance(156, 210))!),
  ).toEqual(["但是等等!?", "真的是", "现在吗!?"]);

  // 45° 斜泡允许错顶兜底；扁椭圆横排均衡折行。
  const c = Math.cos(Math.PI / 4);
  const s = Math.sin(Math.PI / 4);
  const sloped = plan(
    "vertical-rl",
    "因为当时没能狠下心离开那间房间才酿成现在这个局面",
    240,
    320,
    make_distance(240, 320, (x, y) => {
      const dx = x + 0.5 - 120;
      const dy = y + 0.5 - 160;
      const r = Math.hypot((dx * c + dy * s) / 60, (-dx * s + dy * c) / 180);
      return r <= 1 ? Math.max(1, (1 - r) * 60) : 0;
    }),
  )!;
  expect(new Set(sloped.lines.map((l) => l.inlineStart)).size).toBeGreaterThan(1);

  const wide = plan(
    "horizontal-tb",
    "这比赛来得正好！而且我还有整整一天可以准备……",
    368,
    122,
    ellipse_distance(368, 122),
  )!;
  expect(wide.lines.length).toBe(3);
  expect(texts(wide)[0]).toBe("这比赛来得正好！");
});

it("竖排标点映射与行首禁则、纯数字方向、显式空行与固定字号超限处理", () => {
  const manga = plan(
    "vertical-rl",
    "水原还没真的「喜欢上」我，…—",
    96,
    128,
    rect_distance(96, 128),
  )!;
  expect(texts(manga).join("")).toBe("水原还没真的「喜欢上」我︐︙—");

  // 竖排波浪号统一走原生居中 vert（~ 归一化为 ～），中点保留原字符身份；横排全部保持原样。
  const waveAndDots = "甲～乙〜丙~丁·戊・己";
  expect(texts(plan("vertical-rl", waveAndDots, 96, 160, rect_distance(96, 160))!).join("")).toBe(
    "甲～乙〜丙～丁·戊・己",
  );
  expect(texts(plan("horizontal-tb", waveAndDots, 240, 64, rect_distance(240, 64))!).join("")).toBe(
    waveAndDots,
  );

  // 取消配对括号静态映射后，原字符的行首尾禁则仍须生效（「 不落列尾、」 不落列首）。
  const brackets = plan("vertical-rl", "甲乙「丙丁」戊", 120, 80, rect_distance(120, 80), {
    fontSize: 20,
  })!;
  expect(brackets.lines.length).toBeGreaterThanOrEqual(2);
  expect(texts(brackets).every((line) => !line.endsWith("「") && !line.startsWith("」"))).toBe(
    true,
  );

  // 每列最多三格，问号必须和「吗」一起移到下一列。
  const marks = plan("vertical-rl", "你好吗？好!", 84, 80, rect_distance(84, 80), {
    fontSize: 20,
  })!;
  expect(texts(marks).join("")).toBe("你好吗︖好︕");
  expect(texts(marks).every((line) => !line.startsWith("︖"))).toBe(true);

  expect(plan("vertical-rl", "355！", 56, 120, rect_distance(56, 120))?.direction).toBe(
    "vertical-rl",
  );
  expect(
    texts(
      plan("vertical-rl", "甲乙\n\n丙丁", 120, 120, rect_distance(120, 120), { fontSize: 20 })!,
    ),
  ).toContain("");
  expect(
    plan("vertical-rl", "甲乙\n\n丙丁", 120, 120, rect_distance(120, 120), { fontSize: 100 }),
  ).toBeUndefined();
});

it("凹口气泡避开居中空洞，无框薄条与矩形旁白框字号高于椭圆气泡", () => {
  const notched = plan(
    "horizontal-tb",
    "避开空洞",
    120,
    160,
    make_distance(120, 160, (x, y) => {
      if (y >= 55 && y < 105) return 0;
      const ly = y < 55 ? y : y - 105;
      return Math.min(x + 1, ly + 1, 120 - x, 55 - ly);
    }),
  )!;
  for (const line of notched.lines) {
    expect(line.slot.blockStart + notched.fontSize <= 55 || line.slot.blockStart >= 105).toBe(true);
  }

  const bubble = plan("horizontal-tb", "突发新闻", 200, 30, rect_distance(200, 30), {
    kind: "bubble",
  })!;
  const unframed = plan("horizontal-tb", "突发新闻", 200, 30, rect_distance(200, 30), {
    kind: "unframed",
  })!;
  expect(unframed.fontSize).toBeGreaterThan(bubble.fontSize);

  const caption = "全国进入高度戒备，袭击的幕后主使仍不明朗。";
  expect(plan("horizontal-tb", caption, 200, 68, rect_distance(200, 68))!.fontSize).toBeGreaterThan(
    plan("horizontal-tb", caption, 226, 77, ellipse_distance(226, 77))!.fontSize,
  );
});

it("斜长条启用旋转后字号显著提升，竖排斜框转英文横排仍沿用原角度", () => {
  const angle = -30;
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // 局部 220x36 矩形逆时针旋转 30° 落在 224x148 外接框内，像素精确到边欧氏距离。
  const w = 224;
  const h = 148;
  const halfW = 110;
  const halfH = 18;
  const tiltedStrip = make_distance(w, h, (x, y) => {
    const dx = x + 0.5 - w / 2;
    const dy = y + 0.5 - h / 2;
    const u = cos * dx + sin * dy;
    const v = -sin * dx + cos * dy;
    return Math.abs(u) <= halfW && Math.abs(v) <= halfH
      ? Math.min(halfW - Math.abs(u), halfH - Math.abs(v))
      : 0;
  });
  const upright = plan("horizontal-tb", "笔记本雨宫静久", w, h, tiltedStrip, { kind: "unframed" })!;
  const rotated = plan("horizontal-tb", "笔记本雨宫静久", w, h, tiltedStrip, {
    kind: "unframed",
    angle,
  })!;
  expect(rotated.fontSize).toBeGreaterThan(upright.fontSize);
  expect(rotated.transform?.angle).toBe(angle);

  // 倾斜竖排信纸遇到英文自动切为横排，仍沿用原物件旋转角。
  const letter = plan("vertical-rl", "Do not skip classes.", 160, 220, rect_distance(160, 220), {
    angle: -15,
  })!;
  expect(letter.direction).toBe("horizontal-tb");
  expect(letter.transform?.angle).toBe(-15);
});

it("横排左对齐尽量写满前行，保留短尾行，缺省仍居中", () => {
  const paragraph =
    "杰克罗伯茨上尉一直想报效祖国，大学期间他是所在工程专业唯一获任命为少尉的学生。";
  // 左上角有缺口，第二行仍应与第一行共用左缘。容器能放三行，正文两行即可排完。
  const distance = make_distance(510, 90, (x, y) =>
    Math.max(0, Math.min(x + 1 - (y < 45 ? 22 : 0), y + 1, 510 - x, 90 - y)),
  );
  const options = { kind: "unframed", fontSize: 20 } as const;
  const centered = plan("horizontal-tb", paragraph, 510, 90, distance, options)!;
  const left = plan("horizontal-tb", paragraph, 510, 90, distance, { ...options, align: "start" })!;

  const start = left.lines[0]!.slot.inlineLow;
  expect(left.lines.map((line) => line.inlineStart)).toEqual([start, start]);
  expect(texts(left)[0]!.length).toBeGreaterThan(texts(centered)[0]!.length);
  expect(centered.lines[0]!.inlineStart).toBeGreaterThan(start);
});
