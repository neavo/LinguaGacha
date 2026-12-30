import { expect, it } from "vitest";
import { image_text_stroke_color, image_text_stroke_width } from "./image-text";

it("按文字相对亮度选择反色描边，亮彩字配黑边、暗色与正红配白边", () => {
  expect(image_text_stroke_color([255, 255, 255])).toBe("black");
  expect(image_text_stroke_color([255, 162, 0])).toBe("black");
  expect(image_text_stroke_color([0, 0, 0])).toBe("white");
  expect(image_text_stroke_color([214, 65, 87])).toBe("white");
});

it("描边尺寸支持手动覆写含 0 关闭描边，缺省沿用字号自动公式", () => {
  expect(image_text_stroke_width(20)).toBeCloseTo(3.2);
  expect(image_text_stroke_width(4)).toBe(1.5);
  expect(image_text_stroke_width(100)).toBe(10);
  expect(image_text_stroke_width(20, 0)).toBe(0);
  expect(image_text_stroke_width(20, 6.5)).toBe(6.5);
});
