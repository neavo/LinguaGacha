import type { ImageTextPage } from "./image-text-schema";
export type { ImageTextPage, ImageTextRegion } from "./image-text-schema";

/** 字号与栅格判定共用规则。调用者只提供正文与已确认区域事实。 */
export const IMAGE_TEXT_RULES = Object.freeze({
  fontFile: "LGBaseFont-Regular.ttf",
  lineHeight: 1.1,
  minimumFontSize: 4,
  minimumStroke: 1.5,
  maximumStroke: 10,
  strokeRatio: 0.16,
  antialiasingAllowance: 1,
  squareDistanceCorrection: Math.SQRT2,
  batchTimeoutMs: 600_000,
  maximumMaterialBytes: 256_000_000,
});

/** Atlas 图集内单个气泡区域的像素矩形 [x, y, width, height]。 */
export type ImageTextRect = [number, number, number, number];

/** 单个区域的绘字结果：成功时给出图集序号、裁剪矩形与原图像素字号；失败时 sheet 为 null。 */
export type ImageTextPaint = { regionId: string } & (
  | { sheet: number; rect: ImageTextRect; fontSize: number }
  | { sheet: null }
);

/** 宿主批绘字结果：sheets 为原生 PNG 字节（顺序与 paint.sheet 对应），pages 与输入页一一对应。 */
export type ImageTextBatchResult = {
  sheets: Uint8Array[];
  pages: ImageTextPaint[][];
};

export type ImageTextHostOperation = { kind: "render_image_text"; pages: ImageTextPage[] };
export type ImageTextHost = (
  operation: ImageTextHostOperation,
  signal?: AbortSignal,
) => Promise<ImageTextBatchResult>;

/** 排版预留与 Chromium 绘制共用描边宽度。 */
export function image_text_stroke_width(fontSize: number): number {
  const { minimumStroke, maximumStroke, strokeRatio } = IMAGE_TEXT_RULES;
  return Math.min(maximumStroke, Math.max(minimumStroke, fontSize * strokeRatio));
}

const LIGHT_TEXT_STROKE_LUMINANCE = 0.3; // 感知中明度分界（约 Lab L=60）：亮色配黑边，暗色与正红等深彩字配白边。

/** 按文字颜色的线性相对亮度决定反色描边，在纯色底自然隐形并在复杂底与透明底兜底可读性。 */
export function image_text_stroke_color(color: readonly number[]): "black" | "white" {
  const linear = color.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
  return luminance >= LIGHT_TEXT_STROKE_LUMINANCE ? "black" : "white";
}
