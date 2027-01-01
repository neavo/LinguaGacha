import { expect, it } from "vitest";
import type { ImageTextRegion } from "../shared/image-text";
import { plan_image_text, resolve_image_text_font, type MeasuredSegments } from "./image-text-plan";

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
  options: Partial<
    Pick<
      ImageTextRegion,
      | "kind"
      | "fontSize"
      | "sourceFontSize"
      | "strokeWidth"
      | "angle"
      | "align"
      | "lineHeight"
      | "paragraphGap"
    >
  > = {},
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

it("凹口气泡避开居中空洞，无框薄条字号高于同尺寸气泡", () => {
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
  const block = plan("horizontal-tb", "突发新闻", 200, 30, rect_distance(200, 30), {
    kind: "block",
  })!;
  expect(block.fontSize).toBeGreaterThan(bubble.fontSize);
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
  const upright = plan("horizontal-tb", "笔记本雨宫静久", w, h, tiltedStrip, { kind: "block" })!;
  const rotated = plan("horizontal-tb", "笔记本雨宫静久", w, h, tiltedStrip, {
    kind: "block",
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
  const options = { kind: "block", fontSize: 20 } as const;
  const centered = plan("horizontal-tb", paragraph, 510, 90, distance, options)!;
  const left = plan("horizontal-tb", paragraph, 510, 90, distance, { ...options, align: "start" })!;

  const start = left.lines[0]!.slot.inlineLow;
  expect(left.lines.map((line) => line.inlineStart)).toEqual([start, start]);
  expect(texts(left)[0]!.length).toBeGreaterThan(texts(centered)[0]!.length);
  expect(centered.lines[0]!.inlineStart).toBeGreaterThan(start);
});

it("竖排无框无论单多列均按首缘流式贴顶，单列换行轴居中且气泡仍垂直居中均衡", () => {
  const paragraph = "她的名字叫萨菲拉，虽然我们都还是新手，但两人一起跨越了无数困难。";
  const distance = rect_distance(160, 260);
  const block = plan("vertical-rl", paragraph, 160, 260, distance, {
    kind: "block",
    fontSize: 20,
  })!;
  const bubble = plan("vertical-rl", paragraph, 160, 260, distance, {
    kind: "bubble",
    fontSize: 20,
  })!;

  expect(block.lines.length).toBeGreaterThanOrEqual(3);
  const topEdge = block.lines[0]!.slot.inlineLow;
  expect(block.lines.every((line) => line.inlineStart === topEdge)).toBe(true);
  // 顺排无框从右缘起步，前列写满、末列自然短尾；气泡则居中且列长更均衡。
  expect(block.lines[0]!.slot.blockStart).toBeLessThan(bubble.lines[0]!.slot.blockStart);
  const blockLens = texts(block).map((line) => line.length);
  const bubbleLens = texts(bubble).map((line) => line.length);
  expect(blockLens[0]! - blockLens.at(-1)!).toBeGreaterThan(
    Math.max(...bubbleLens) - Math.min(...bubbleLens),
  );

  // 竖排单列无框（如单列对白或独白）同样贴顶起排，且换行轴保持居中于原框中心；竖排单列气泡仍垂直居中。
  const singleBlock = plan("vertical-rl", "故事简介", 64, 240, rect_distance(64, 240), {
    kind: "block",
    fontSize: 24,
  })!;
  expect(singleBlock.lines).toHaveLength(1);
  expect(singleBlock.lines[0]!.inlineStart).toBe(singleBlock.lines[0]!.slot.inlineLow);
  expect(singleBlock.lines[0]!.slot.blockStart).toBe(20);

  const singleBubble = plan("vertical-rl", "故事简介", 48, 240, rect_distance(48, 240), {
    kind: "bubble",
    fontSize: 24,
  })!;
  expect(singleBubble.lines).toHaveLength(1);
  expect(singleBubble.lines[0]!.inlineStart).toBeGreaterThan(
    singleBubble.lines[0]!.slot.inlineLow + 20,
  );
});

it("无框多段按单换行执行线性的行距与段距步进，窄框允许弹性微缩段距", () => {
  const twoParas = "神明与人类共存的世界里，此刻正进行着一场重要采购。\n故事就从这里开始。";
  const size = 20;
  const lineHeight = 1.6;
  const paragraphGap = 0.8;
  const wide = plan("vertical-rl", twoParas, 260, 320, rect_distance(260, 320), {
    kind: "block",
    fontSize: size,
    lineHeight,
    paragraphGap,
  })!;

  // 第一段 2 列，第二段 1 列；全部列齐顶，段内与段间步进分别对齐 lineHeight 与 lineHeight + paragraphGap。
  expect(wide.lines.length).toBe(3);
  const topEdge = wide.lines[0]!.slot.inlineLow;
  expect(wide.lines.every((line) => line.inlineStart === topEdge)).toBe(true);
  const intraStep = wide.lines[1]!.slot.blockStart - wide.lines[0]!.slot.blockStart;
  const interStep = wide.lines[2]!.slot.blockStart - wide.lines[1]!.slot.blockStart;
  expect(intraStep).toBe(Math.round(size * lineHeight));
  expect(interStep).toBe(Math.round(size * (lineHeight + paragraphGap)));

  // 收窄宽度使完整 paragraphGap 放不下第 3 列，但 0.65x 弹性微缩段距可稳稳放下。
  const firstStart = wide.lines[0]!.slot.blockStart;
  const tightWidth =
    firstStart * 2 +
    Math.round(size * lineHeight + size * (lineHeight + paragraphGap * 0.65)) +
    size +
    2;
  const tight = plan("vertical-rl", twoParas, tightWidth, 320, rect_distance(tightWidth, 320), {
    kind: "block",
    fontSize: size,
    lineHeight,
    paragraphGap,
  })!;
  expect(tight.lines.length).toBe(3);
  const shrunkInterStep = tight.lines[2]!.slot.blockStart - tight.lines[1]!.slot.blockStart;
  expect(shrunkInterStep).toBeGreaterThan(intraStep);
  expect(shrunkInterStep).toBeLessThan(interStep);
});

it("多段长文（单换行与手动多空行）在毫秒级完成规划不卡死", () => {
  const paragraphs = [
    "就是这样一位贫穷冒险者的我，在某天迎来了意想不到的转机。接下讨伐哥布林的委托时，我在郊外森林救下了一名迷路女孩。",
    "细问之下才得知，她瞒着家人独自外出，结果倒霉撞上了哥布林群。幸好我及时赶到，要是再晚几天想想后果就令人不寒而栗。",
    "其实接下来才是重点——那名女孩竟是贵族千金。将她护送回宅邸后，对方感激涕零，给了我一大笔足够买下整套装备的酬金。",
    "天降横财让我喜不自胜，顺路去常光顾的道具店补给消耗品时，我便在那里与命运中的她相遇了。",
  ];
  const distance = rect_distance(720, 960);

  const t0 = performance.now();
  const singleBreak = plan("vertical-rl", paragraphs.join("\n"), 720, 960, distance, {
    kind: "block",
    lineHeight: 1.65,
    paragraphGap: 0.9,
  })!;
  const singleMs = performance.now() - t0;
  expect(singleBreak.lines.length).toBeGreaterThanOrEqual(8);
  expect(singleMs).toBeLessThan(500);

  const t1 = performance.now();
  const doubleBreak = plan("vertical-rl", paragraphs.join("\n\n"), 720, 960, distance, {
    kind: "block",
    lineHeight: 1.4,
  })!;
  const doubleMs = performance.now() - t1;
  expect(texts(doubleBreak)).toContain("");
  expect(doubleMs).toBeLessThan(1500);

  // 竖排无框手动多空行中单列段落须与多列段落保持同一顶缘，不单独落回垂直居中。
  const multiGap = plan(
    "vertical-rl",
    "神明与人类共存的世界里，此刻正进行着一场重要采购。\n\n故事开始。",
    220,
    280,
    rect_distance(220, 280),
    { kind: "block", fontSize: 20 },
  )!;
  const nonEmptyStarts = multiGap.lines
    .filter((line) => line.parts.some((part) => part.text !== ""))
    .map((line) => line.inlineStart);
  expect(new Set(nonEmptyStarts)).toEqual(new Set([multiGap.lines[0]!.slot.inlineLow]));
});

it("异形首列削窄、英文折叠空格多空行与竖转横方向切换均不丢合法解", () => {
  // 1) 右上角被气泡削去一半高度的竖排无框多段：首列窄、次列宽，累计容量必须允许 2 列装下第一段。
  const notchedRightTop = make_distance(120, 260, (x, y) => {
    if (x >= 80 && y < 140) return 0;
    const minY = x >= 80 ? 140 : 0;
    return Math.min(x + 1, y - minY + 1, 120 - x, 260 - y);
  });
  const notched = plan("vertical-rl", "第一段文字内容足够长\n第二段", 120, 260, notchedRightTop, {
    kind: "block",
    fontSize: 20,
    lineHeight: 1.2,
  });
  expect(notched).toBeDefined();
  expect(notched!.lines.length).toBeGreaterThanOrEqual(3);

  // 2) 紧凑英文多空行气泡：每行安全宽 56px，两行总宽 112px 介于净宽 110px 与含空格宽 117px 之间，不得误剪。
  const compactEnglish = plan(
    "horizontal-tb",
    "Hello world\n\nAlpha omega",
    70,
    160,
    rect_distance(70, 160),
    {
      kind: "bubble",
      fontSize: 20,
    },
  );
  expect(compactEnglish).toBeDefined();
  expect(texts(compactEnglish!)).toEqual(["Hello", "world", "", "Alpha", "omega"]);

  // 3) 竖排无框遇到纯英文自动转横排时，不沿用原竖排的超大列距 `lineHeight`。
  const latinFallback = plan(
    "vertical-rl",
    "Explore the dungeon carefully and prepare enough supplies.",
    220,
    120,
    rect_distance(220, 120),
    { kind: "block", fontSize: 16, lineHeight: 2.0, paragraphGap: 1.0 },
  )!;
  expect(latinFallback.direction).toBe("horizontal-tb");
  expect(latinFallback.lines.length).toBeGreaterThanOrEqual(2);
  const step = latinFallback.lines[1]!.slot.blockStart - latinFallback.lines[0]!.slot.blockStart;
  expect(step).toBeLessThan(24);
});

it("原稿字号按容器分治：无框守原字号上限、气泡放开回填并设防爆顶、纯墨盒最少行保自然行数", () => {
  const distance = rect_distance(120, 420);
  const args = ["vertical-rl", "短句", 120, 420, distance] as const;

  // 1) 无框在空阔容器中受原稿字号上界约束保持在原字号附近；显式锁定字号优先；长译文缩字无阻碍。
  const blockUnbounded = plan(...args, { kind: "block" })!.fontSize;
  const blockBounded = plan(...args, { kind: "block", sourceFontSize: 24 })!.fontSize;
  expect(blockBounded).toBeGreaterThanOrEqual(24);
  expect(blockBounded).toBeLessThanOrEqual(27);
  expect(blockBounded).toBeLessThan(blockUnbounded);
  expect(plan(...args, { kind: "block", sourceFontSize: 24, fontSize: 44 })!.fontSize).toBe(44);

  const crowded = rect_distance(140, 80);
  const longText = "这是一段必须缩小才能放进紧凑容器里的长译文内容";
  expect(
    plan("horizontal-tb", longText, 140, 80, crowded, { kind: "block", sourceFontSize: 40 })!
      .fontSize,
  ).toBe(plan("horizontal-tb", longText, 140, 80, crowded, { kind: "block" })!.fontSize);

  // 2) 气泡在常规浓缩译文中突破原字号舒展填满气泡腔体，极端大泡单字受 2.0x 防爆天花板保护不炸成巨字。
  const bubbleExpanded = plan("vertical-rl", "真的吗", 160, 220, ellipse_distance(160, 220), {
    kind: "bubble",
    sourceFontSize: 24,
  })!.fontSize;
  expect(bubbleExpanded).toBeGreaterThan(28);

  const bigBubble = ellipse_distance(320, 420);
  const bigSingleUnbounded = plan("vertical-rl", "嗯", 320, 420, bigBubble, {
    kind: "bubble",
  })!.fontSize;
  const bigSingleCapped = plan("vertical-rl", "嗯", 320, 420, bigBubble, {
    kind: "bubble",
    sourceFontSize: 28,
  })!.fontSize;
  expect(bigSingleCapped).toBeLessThanOrEqual(56);
  expect(bigSingleCapped).toBeLessThan(bigSingleUnbounded);

  // 3) 纯墨盒面积与同分最少行决胜使横泡与竖泡保持自然舒展行数，不因补填行缝过度拆行。
  const wideHorizontal = plan(
    "horizontal-tb",
    "你妈大概在上班，但你爸肯定在你的空间站上。他坐在上面监测你的归来。他已经这样好几个月了。",
    460,
    280,
    ellipse_distance(460, 280),
    { kind: "bubble", sourceFontSize: 25 },
  )!;
  expect(wideHorizontal.lines.length).toBeLessThanOrEqual(5);

  const tallVertical = plan(
    "vertical-rl",
    "因为拍了各种攒了不少",
    560,
    960,
    ellipse_distance(560, 960),
    { kind: "bubble", sourceFontSize: 80 },
  )!;
  expect(tallVertical.lines.length).toBeLessThanOrEqual(3);
});

it("解析区域字体安全转义引号并拼内置兜底，关闭描边释放窄框字号空间", () => {
  expect(resolve_image_text_font({})).toMatchObject({ family: "ImageText", custom: false });
  expect(resolve_image_text_font({ font: '  My "Comic" Font  ', fontWeight: 700 })).toMatchObject({
    family: '"My \\"Comic\\" Font", ImageText',
    weight: 700,
    custom: true,
  });

  const strip = rect_distance(200, 30);
  const defaultStroke = plan("horizontal-tb", "突发新闻", 200, 30, strip, { kind: "block" })!;
  const noStroke = plan("horizontal-tb", "突发新闻", 200, 30, strip, {
    kind: "block",
    strokeWidth: 0,
  })!;
  expect(noStroke.fontSize).toBeGreaterThan(defaultStroke.fontSize);
});
