import { Type, type Static } from "typebox";
import { IMAGE_TEXT_RULES } from "./image-text";

export const IMAGE_ID_SCHEMA = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9_-]+$",
}); // 跨包与页面引用的稳定标识。
export const IMAGE_FONT_SIZE_SCHEMA = Type.Integer({ minimum: IMAGE_TEXT_RULES.minimumFontSize }); // 固定字号下限与绘字最小字号规则一致。
const COLOR_CHANNEL = Type.Integer({ minimum: 0, maximum: 255 }); // sRGB 单通道整型色值 [0, 255]。

// 图片包和绘字请求共用区域身份与版式，避免封包接受的字段在绘字时被拒绝。
export const IMAGE_TEXT_FIELDS = {
  regionId: IMAGE_ID_SCHEMA,
  kind: Type.Union([Type.Literal("bubble"), Type.Literal("unframed")]),
  direction: Type.Union([Type.Literal("horizontal-tb"), Type.Literal("vertical-rl")]),
  textColor: Type.Tuple([COLOR_CHANNEL, COLOR_CHANNEL, COLOR_CHANNEL]),
  strokeColor: Type.Optional(Type.Tuple([COLOR_CHANNEL, COLOR_CHANNEL, COLOR_CHANNEL])), // 原图实测外描边 RGB，缺省按字色亮度自动反色。
  fontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA),
  sourceFontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA), // 原图正文估算字号（像素），供无框自动字号封顶防单行暴涨。
  angle: Type.Optional(Type.Number({ exclusiveMinimum: -180, maximum: 180 })), // 相对正立方向的顺时针度数。
  align: Type.Optional(Type.Literal("start")), // 横排默认居中，指定 `start` 时左对齐。竖排仍按列齐顶。
  lineHeight: Type.Optional(Type.Number({ minimum: 1.0, maximum: 2.5 })), // 原图段内行距倍率，缺省回退默认行距。
  paragraphGap: Type.Optional(Type.Number({ minimum: 0, maximum: 2.0 })), // 原图段间额外留距（单位 em），单换行分段时生效。
};

const SIZE = Type.Tuple([Type.Integer({ minimum: 1 }), Type.Integer({ minimum: 1 })]); // 区域像素宽高 [width, height]。
const REGION = Type.Object(
  {
    ...IMAGE_TEXT_FIELDS,
    size: SIZE,
    distance: Type.String(), // Base64 编码的 little-endian Float32 距离场。
    text: Type.String(),
  },
  { additionalProperties: false },
); // 单个待绘字区域的完整请求契约。
export const IMAGE_TEXT_PAGE_SCHEMA = Type.Array(REGION, { minItems: 1, maxItems: 10000 }); // 单页绘字请求数组契约。
export type ImageTextRegion = Static<typeof REGION>;
export type ImageTextPage = Static<typeof IMAGE_TEXT_PAGE_SCHEMA>;
