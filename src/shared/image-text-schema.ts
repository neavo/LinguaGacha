import { Type, type Static } from "typebox";
import { IMAGE_TEXT_RULES } from "./image-text";

export const IMAGE_ID_SCHEMA = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9_-]+$",
}); // 跨包与页面引用的稳定标识。
export const IMAGE_FONT_SIZE_SCHEMA = Type.Integer({ minimum: IMAGE_TEXT_RULES.minimumFontSize });
const COLOR_CHANNEL = Type.Integer({ minimum: 0, maximum: 255 });

// 图片包和绘字请求共用区域身份与版式，避免封包接受的字段在绘字时被拒绝。
export const IMAGE_TEXT_FIELDS = {
  regionId: IMAGE_ID_SCHEMA,
  kind: Type.Union([Type.Literal("bubble"), Type.Literal("unframed")]),
  direction: Type.Union([Type.Literal("horizontal-tb"), Type.Literal("vertical-rl")]),
  textColor: Type.Tuple([COLOR_CHANNEL, COLOR_CHANNEL, COLOR_CHANNEL]),
  fontSize: Type.Optional(IMAGE_FONT_SIZE_SCHEMA),
  angle: Type.Optional(Type.Number({ exclusiveMinimum: -180, maximum: 180 })), // 相对正立方向的顺时针度数。
  align: Type.Optional(Type.Literal("start")), // 横排默认居中，指定 `start` 时左对齐。竖排仍按列齐顶。
};

const SIZE = Type.Tuple([Type.Integer({ minimum: 1 }), Type.Integer({ minimum: 1 })]);
const REGION = Type.Object(
  {
    ...IMAGE_TEXT_FIELDS,
    size: SIZE,
    distance: Type.String(),
    text: Type.String(),
  },
  { additionalProperties: false },
);
export const IMAGE_TEXT_PAGE_SCHEMA = Type.Array(REGION, { minItems: 1, maxItems: 10000 });
export type ImageTextRegion = Static<typeof REGION>;
export type ImageTextPage = Static<typeof IMAGE_TEXT_PAGE_SCHEMA>;
