import { Type, type Static } from "typebox";
import { IMAGE_TEXT_RULES } from "./image-text";

export const IMAGE_ID_SCHEMA = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9_-]+$",
}); // 跨包与页面引用的稳定标识。
export const IMAGE_FONT_SIZE_SCHEMA = Type.Integer({ minimum: IMAGE_TEXT_RULES.minimumFontSize }); // 固定字号下限与绘字最小字号规则一致。
export const IMAGE_FONT_SCHEMA = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[^\\x00-\\x1f\\x7f;]*[^\\s\\x00-\\x1f\\x7f;][^\\x00-\\x1f\\x7f;]*$",
}); // 本机系统字体族名，拒绝纯空白、控制字符与分号。
export const IMAGE_FONT_WEIGHT_SCHEMA = Type.Integer({
  minimum: IMAGE_TEXT_RULES.minimumFontWeight,
  maximum: IMAGE_TEXT_RULES.maximumFontWeight,
}); // CSS 字重值（如 400 常规、700 粗体）。
export const IMAGE_STROKE_WIDTH_SCHEMA = Type.Number({
  minimum: 0,
  maximum: IMAGE_TEXT_RULES.maximumStrokeWidth,
}); // 手动描边宽度（像素），0 表示关闭描边。
const COLOR_CHANNEL = Type.Integer({ minimum: 0, maximum: 255 }); // sRGB 单通道整型色值 [0, 255]。
const RGB_COLOR = Type.Tuple([COLOR_CHANNEL, COLOR_CHANNEL, COLOR_CHANNEL]); // sRGB 三通道元组 [r, g, b]。

// 图片包和绘字请求共用区域身份与版式，避免封包接受的字段在绘字时被拒绝。
export const IMAGE_TEXT_FIELDS = {
  regionId: IMAGE_ID_SCHEMA, // 页内唯一区域标识。
  kind: Type.Union([Type.Literal("bubble"), Type.Literal("block")]), // 区域形态：气泡或无框文字。
  direction: Type.Union([Type.Literal("horizontal-tb"), Type.Literal("vertical-rl")]), // 书写方向：横排或竖排。
  font: Type.Optional(IMAGE_FONT_SCHEMA), // 本机系统字体族名，缺省使用内置字体并作为缺字兜底。
  fontWeight: Type.Optional(IMAGE_FONT_WEIGHT_SCHEMA), // 字重数值，缺省 400（常规）。
  textColor: RGB_COLOR, // 文字主色 [r, g, b]。
  strokeColor: Type.Optional(RGB_COLOR), // 实测或指定的外描边色，缺省按字色亮度自动反色。
  strokeWidth: Type.Optional(IMAGE_STROKE_WIDTH_SCHEMA), // 手动描边尺寸（像素），缺省按字号自动计算，0 表示无描边。
  fontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA), // 显式锁定字号（像素），缺省自动寻优。
  sourceFontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA), // 原稿正文的估算字号（像素），用于自动字号上界约束与 QA 缩字检测。
  angle: Type.Optional(Type.Number({ exclusiveMinimum: -180, maximum: 180 })), // 相对正立方向的顺时针度数。
  align: Type.Optional(Type.Literal("start")), // 横排默认居中，指定 `start` 时左对齐。竖排仍按列齐顶。
  lineHeight: Type.Optional(Type.Number({ minimum: 1.0, maximum: 2.5 })), // 原图段内行距倍率，缺省回退默认行距。
  paragraphGap: Type.Optional(Type.Number({ minimum: 0, maximum: 2.0 })), // 原图段间额外留距（单位 em），单换行分段时生效。
};

/** 渲染期整册强制覆盖样式契约；`strokeColor: null` 表示清除包内实测描边色并恢复自动反色。 */
export const IMAGE_TEXT_STYLE_SCHEMA = Type.Object(
  {
    font: Type.Optional(IMAGE_FONT_SCHEMA), // 强制覆盖本机字体族名。
    fontWeight: Type.Optional(IMAGE_FONT_WEIGHT_SCHEMA), // 强制覆盖字重（100..900）。
    fontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA), // 强制锁定字号（像素）。
    textColor: Type.Optional(RGB_COLOR), // 强制覆盖文字颜色。
    strokeColor: Type.Optional(Type.Union([RGB_COLOR, Type.Null()])), // 强制覆盖描边色，null 清除包内实测值恢复自动反色。
    strokeWidth: Type.Optional(IMAGE_STROKE_WIDTH_SCHEMA), // 强制覆盖描边宽度（像素，0 关闭描边）。
  },
  { additionalProperties: false },
);
export type ImageTextStyle = Static<typeof IMAGE_TEXT_STYLE_SCHEMA>; // 渲染期整册样式覆写对象类型。

const SIZE = Type.Tuple([Type.Integer({ minimum: 1 }), Type.Integer({ minimum: 1 })]); // 区域像素宽高 [width, height]。
const REGION = Type.Object(
  {
    ...IMAGE_TEXT_FIELDS,
    size: SIZE,
    distance: Type.String(), // Base64 编码的 little-endian Float32 距离场。
    text: Type.String(), // 待绘最终译文正文。
  },
  { additionalProperties: false },
); // 单个待绘字区域的完整请求契约。
export const IMAGE_TEXT_PAGE_SCHEMA = Type.Array(REGION, { minItems: 1, maxItems: 10000 }); // 单页绘字请求数组契约。
export type ImageTextRegion = Static<typeof REGION>; // 单个待绘字区域请求类型。
export type ImageTextPage = Static<typeof IMAGE_TEXT_PAGE_SCHEMA>; // 单页绘字区域数组类型。
