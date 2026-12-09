import { expect, it } from "vitest";
import {
  IMAGE_TEXT_RULES as RULES,
  image_text_stroke_width,
  type ImageTextRegion,
} from "../shared/image-text";
import { image_text_slots } from "./image-text-layout";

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
  expect(slots.fillRatio).toBeCloseTo(0.6);
});

it("无框紧框不叠加气泡内留白，薄条下仍满足像素门禁底线", () => {
  const bubble = fixture(200, 30, false, "bubble");
  const unframed = fixture(200, 30, false, "unframed");
  const bubbleSlots = image_text_slots(bubble.region, bubble.distance);
  const unframedSlots = image_text_slots(unframed.region, unframed.distance);
  expect(unframedSlots.maximumFontSize).toBeGreaterThan(bubbleSlots.maximumFontSize);
  const size = 22;
  const margin = image_text_stroke_width(size) / 2 + RULES.antialiasingAllowance;
  const stacks = [...unframedSlots.stacks(size, false, 1)];
  expect(stacks.length).toBeGreaterThan(0);
  for (const slot of stacks[0]!)
    for (let y = slot.blockStart; y < slot.blockStart + size; y++)
      for (let x = slot.inlineLow; x < slot.inlineHigh; x++)
        expect(
          unframed.distance[y * 200 + x]! - RULES.squareDistanceCorrection,
        ).toBeGreaterThanOrEqual(margin);
});
