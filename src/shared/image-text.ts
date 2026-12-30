import type { ImageTextPage } from "./image-text-schema";
export type { ImageTextPage, ImageTextRegion, ImageTextStyle } from "./image-text-schema";

/** 字号与栅格判定共用规则。调用者只提供正文与已确认区域事实。 */
export const IMAGE_TEXT_RULES = Object.freeze({
  fontFile: "LGBaseFont-Regular.ttf", // 内置常规体字体文件。
  boldFontFile: "LGBaseFont-Bold.ttf", // 内置粗体字体文件。
  defaultFontWeight: 400, // 缺省字重（常规）。
  minimumFontWeight: 100, // 允许的最低 CSS 字重。
  maximumFontWeight: 900, // 允许的最高 CSS 字重。
  lineHeight: 1.1, // 默认行距倍率。
  minimumFontSize: 4, // 最小允许字号（像素）。
  minimumStroke: 1.5, // 自动描边下限（像素）。
  maximumStroke: 10, // 自动描边上限（像素）。
  maximumStrokeWidth: 30, // 手动描边上限（像素）。
  strokeRatio: 0.16, // 自动描边相对字号比例。
  antialiasingAllowance: 1, // 抗锯齿外扩余量（像素）。
  squareDistanceCorrection: Math.SQRT2, // 栅格像素中心到边界的距离校正。
  batchTimeoutMs: 600_000, // 单批绘字宿主超时上限（毫秒）。
  maximumMaterialBytes: 256_000_000, // 单批输入与距离场总字节上限。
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

/** 本机可用系统字体族摘要，供 Agent 核对精确族名与可用字重样式。 */
export type ImageTextFontInfo = {
  family: string; // CSS `font-family` 精确族名。
  styles: string[]; // 该族在本机已安装的字重/字形样式名列表。
  fullNames: string[]; // 本机完整字面名（含 Windows 等平台的中文本地化字体名）。
};

export type ImageTextRenderOperation = { kind: "render_image_text"; pages: ImageTextPage[] }; // 批量排版绘字请求。
export type ImageTextListFontsOperation = { kind: "list_image_text_fonts" }; // 枚举本机已安装字体请求。
export type ImageTextHostOperation = ImageTextRenderOperation | ImageTextListFontsOperation; // 绘字宿主受理的全部操作联合。

/** 绘字宿主能力：批绘字返回图集与区域结果，字体查询返回本机已安装字体族列表。 */
export type ImageTextHost = {
  (operation: ImageTextRenderOperation, signal?: AbortSignal): Promise<ImageTextBatchResult>;
  (operation: ImageTextListFontsOperation, signal?: AbortSignal): Promise<ImageTextFontInfo[]>;
  (
    operation: ImageTextHostOperation,
    signal?: AbortSignal,
  ): Promise<ImageTextBatchResult | ImageTextFontInfo[]>;
};

/** 排版预留与 Chromium 绘制共用描边宽度；显式指定时直接生效（0 表示关闭描边）。 */
export function image_text_stroke_width(fontSize: number, strokeWidth?: number): number {
  if (strokeWidth !== undefined) return strokeWidth;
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
