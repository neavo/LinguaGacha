import { expect, it } from "vitest";
import { image_text_stroke_color } from "./image-text";

it("按文字相对亮度选择反色描边，亮彩字配黑边、暗色与正红配白边", () => {
  expect(image_text_stroke_color([255, 255, 255])).toBe("black");
  expect(image_text_stroke_color([255, 162, 0])).toBe("black");
  expect(image_text_stroke_color([0, 0, 0])).toBe("white");
  expect(image_text_stroke_color([214, 65, 87])).toBe("white");
});
