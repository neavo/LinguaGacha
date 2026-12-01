import { Type } from "typebox";

import type { JsonValue } from "./json";

const json_primitive_schema = Type.Union([
  Type.Null(),
  Type.Boolean(),
  Type.Number(),
  Type.String(),
]);
// TypeBox 的递归 Static 在深层退化为 any，保留递归 JSON 类型并复用同一基础值域。
export const JSON_VALUE_SCHEMA = Type.Unsafe<JsonValue>(
  Type.Cyclic(
    {
      JsonValue: Type.Union([
        json_primitive_schema,
        Type.Array(Type.Ref("JsonValue")),
        Type.Record(Type.String(), Type.Ref("JsonValue")),
      ]),
    },
    "JsonValue",
  ),
);
