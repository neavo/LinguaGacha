import { expect, it } from "vitest";
import {
  IMAGE_TEXT_RULES as RULES,
  image_text_stroke_width,
  type ImageTextRegion,
} from "../shared/image-text";
import { image_text_slots, rotate_distance_field } from "./image-text-layout";

/** 构造指定尺寸的矩形距离场夹具，供横竖排对称与占比测试复用。 */
function fixture(
  width: number,
  height: number,
  vertical = false,
  kind: ImageTextRegion["kind"] = "bubble",
) {
  const region: Pick<ImageTextRegion, "size" | "direction" | "kind"> = {
    size: [width, height],
    direction: vertical ? "vertical-rl" : "horizontal-tb",
    kind,
  };
  const distance = Float32Array.from({ length: width * height }, (_, index) =>
    Math.min(
      (index % width) + 1,
      Math.floor(index / width) + 1,
      width - (index % width),
      height - Math.floor(index / width),
    ),
  );
  return { region, distance };
}

it("横竖排共用以气泡主体为中心的安全行带", () => {
  const { region, distance } = fixture(70, 100);
  const size = 25;
  const margin = image_text_stroke_width(size) / 2 + RULES.antialiasingAllowance;
  const stacks = [...image_text_slots(region, distance).stacks(size, false, 3)];
  expect(stacks.length).toBeGreaterThan(0);
  let closest = Infinity;
  for (const slots of stacks)
    for (const slot of slots) {
      expect(slot.anchor).toBeCloseTo(35);
      for (let y = slot.blockStart; y < slot.blockStart + size; y++)
        for (let x = slot.inlineLow; x < slot.inlineHigh; x++)
          closest = Math.min(closest, distance[y * 70 + x]! - RULES.squareDistanceCorrection);
    }
  expect(closest).toBeGreaterThanOrEqual(margin);
  const rotated = fixture(100, 70, true);
  expect([...image_text_slots(rotated.region, rotated.distance).stacks(size, false, 3)]).toEqual(
    stacks,
  );
});

it("文字占比仅以容器掩码面积为分母，忽略空洞区域", () => {
  const { region, distance } = fixture(10, 10);
  for (let row = 0; row < 10; row++) distance.fill(0, row * 10 + 3, row * 10 + 7);

  const slots = image_text_slots(region, distance);
  expect(slots.coverage(24)).toBeCloseTo(0.4);
});

it("无框紧框不叠加气泡内留白，薄条下仍满足像素门禁底线", () => {
  const bubble = fixture(200, 30, false, "bubble");
  const block = fixture(200, 30, false, "block");
  const bubbleSlots = image_text_slots(bubble.region, bubble.distance);
  const blockSlots = image_text_slots(block.region, block.distance);
  expect(blockSlots.maximumFontSize).toBeGreaterThan(bubbleSlots.maximumFontSize);
  const size = 22;
  const margin = image_text_stroke_width(size) / 2 + RULES.antialiasingAllowance;
  const stacks = [...blockSlots.stacks(size, false, 1)];
  expect(stacks.length).toBeGreaterThan(0);
  for (const slot of stacks[0]!)
    for (let y = slot.blockStart; y < slot.blockStart + size; y++)
      for (let x = slot.inlineLow; x < slot.inlineHigh; x++)
        expect(
          block.distance[y * 200 + x]! - RULES.squareDistanceCorrection,
        ).toBeGreaterThanOrEqual(margin);
});

it("旋正距离场收缩斜矩形包围盒并保持逆映射保守余量", () => {
  expect(rotate_distance_field([10, 10], new Float32Array(100), -25)).toBeUndefined();

  const w = 224;
  const h = 148;
  const halfW = 110;
  const halfH = 18;
  const angle = -30;
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // 局部 220x36 矩形逆时针旋转 30° 后的原图精确欧氏距离场。
  const distance = Float32Array.from({ length: w * h }, (_, index) => {
    const dx = (index % w) + 0.5 - w / 2;
    const dy = Math.floor(index / w) + 0.5 - h / 2;
    const u = cos * dx + sin * dy;
    const v = -sin * dx + cos * dy;
    return Math.abs(u) <= halfW && Math.abs(v) <= halfH
      ? Math.min(halfW - Math.abs(u), halfH - Math.abs(v))
      : 0;
  });

  const rotated = rotate_distance_field([w, h], distance, angle)!;
  const [rotW, rotH] = rotated.size;
  expect(rotW).toBeGreaterThanOrEqual(halfW * 2);
  expect(rotH).toBeLessThan(h / 2);
  const positive = rotated.distance.filter((value) => value > 0).length;
  expect(positive / (rotW * rotH)).toBeGreaterThan(0.85);

  // 验证旋正画布上每个正值像素按 transform 逆映回原图解析距离时均满足保守下界。
  const { originX, originY, offsetX, offsetY } = rotated.transform;
  for (let v = 0; v < rotH; v++) {
    for (let u = 0; u < rotW; u++) {
      const value = rotated.distance[v * rotW + u]!;
      if (value <= 0) continue;
      const lu = u + offsetX + 0.5;
      const lv = v + offsetY + 0.5;
      const ox = originX + cos * lu - sin * lv;
      const oy = originY + sin * lu + cos * lv;
      const dx = ox - w / 2;
      const dy = oy - h / 2;
      const ru = cos * dx + sin * dy;
      const rv = -sin * dx + cos * dy;
      const exact =
        Math.abs(ru) <= halfW && Math.abs(rv) <= halfH
          ? Math.min(halfW - Math.abs(ru), halfH - Math.abs(rv))
          : 0;
      expect(value).toBeLessThanOrEqual(exact + 1e-4);
    }
  }
});

it("自定义行距生效，顺排多行按首缘起排且 probe 复用安全行带", () => {
  const { region, distance } = fixture(240, 200, true, "block");
  const slots = image_text_slots({ ...region, lineHeight: 1.6 }, distance);
  const size = 20;
  const leading = [...slots.stacks(size, false, 2, 2, true)];
  const centered = [...slots.stacks(size, false, 2, 2, false)];
  expect(leading.length).toBe(1);
  expect(centered.length).toBe(1);

  const [first, second] = leading[0]!;
  expect(second!.blockStart - first!.blockStart).toBe(Math.round(size * 1.6));
  expect(first!.blockStart).toBeLessThan(centered[0]![0]!.blockStart);

  const probe = slots.probe(size);
  expect(probe.bandAt(probe.firstValid)).toEqual(first);
  expect(probe.bandAt(-1)).toBeUndefined();
  expect(probe.bandAt(probe.block - size + 1)).toBeUndefined();

  // 顺排首缘偏移搜索应跳过已试的首缘与无安全像素的外边界，在有缺口时仍能找到合法偏移行带。
  const searched = [...slots.stacks(size, true, 2, 2, true)];
  expect(searched.length).toBeGreaterThan(0);
  expect(searched.every((stack) => stack[0]!.blockStart > first!.blockStart)).toBe(true);
});

it("关闭描边释放安全行带余量，大描边与外部字体溢墨按需收紧留边且气泡不双重扣边", () => {
  const { region, distance } = fixture(200, 30, false, "block");
  const size = 24;
  // 默认描边下 24px 在 30px 薄条无安全行带，关闭描边（strokeWidth: 0）后可排入。
  expect([...image_text_slots(region, distance).stacks(size, false, 1)]).toHaveLength(0);
  expect([
    ...image_text_slots({ ...region, strokeWidth: 0 }, distance).stacks(size, false, 1),
  ]).toHaveLength(1);
  // 增大描边或外部字体溢墨率后，无框紧框的最大可行字号与留边同步收紧。
  const heavyStroke = image_text_slots({ ...region, strokeWidth: 12 }, distance);
  expect([...heavyStroke.stacks(20, false, 1)]).toHaveLength(0);
  const withBleed = image_text_slots(region, distance, 0.16);
  expect(withBleed.maximumFontSize).toBeLessThan(
    image_text_slots(region, distance).maximumFontSize,
  );
  // 气泡自带 0.14em 阅读留白：外部字体溢墨未超该值时不双重叠加，超过时按较大值兜底门禁。
  const bubble = fixture(120, 80, false, "bubble");
  const bubbleDefault = image_text_slots(bubble.region, bubble.distance).maximumFontSize;
  expect(image_text_slots(bubble.region, bubble.distance, 0.1).maximumFontSize).toBe(bubbleDefault);
  expect(image_text_slots(bubble.region, bubble.distance, 0.2).maximumFontSize).toBeLessThan(
    bubbleDefault,
  );
});

it("安全腔体跨度自动扣除细尾巴与边距，无安全像素时归零", () => {
  // 主体 200x120，下方附加宽 10px、长 80px 的细尾巴（距离值 <= 5），不应计入安全腔体高度。
  const width = 200;
  const height = 200;
  const distance = Float32Array.from({ length: width * height }, (_, index) => {
    const x = index % width;
    const y = Math.floor(index / width);
    if (y < 120) return Math.min(x + 1, y + 1, width - x, 120 - y);
    if (x >= 95 && x < 105) return Math.min(x - 94, 105 - x, height - y);
    return 0;
  });
  const slots = image_text_slots(
    { size: [width, height], direction: "horizontal-tb", kind: "bubble" },
    distance,
  );
  const extent = slots.safeExtent(24);
  expect(extent.inline).toBeGreaterThan(160);
  expect(extent.block).toBeGreaterThan(80);
  expect(extent.block).toBeLessThan(120);
  // 留边超过主体最大内切半径（60px）时，不存在安全像素并归零。
  expect(slots.safeExtent(400)).toEqual({ inline: 0, block: 0 });
});
