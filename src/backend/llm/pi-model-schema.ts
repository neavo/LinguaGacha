import { is_json_record } from "../../domain/json";
import { check_schema } from "../../domain/check-schema";
import { ThinkingLevelMapSchema } from "@earendil-works/pi-ai/providers/model-schema";
import { CompatSchemasByApi } from "@earendil-works/pi-ai/providers/compat-schema";
import type { TSchema } from "typebox";

/** 远端目录与本地覆盖沿用同一份 Pi 思考档位定义。 */
export function valid_thinking_level_map(value: unknown): boolean {
  return check_schema(ThinkingLevelMapSchema as TSchema, value);
}

/** 上游缓存允许 SDK 扩展字段；本地覆盖只接受当前协议认识的字段。 */
export function valid_compat(api: string, value: unknown, known_fields_only = false): boolean {
  if (!is_json_record(value)) return false;
  if (!Object.hasOwn(CompatSchemasByApi, api)) return !known_fields_only;
  const schema = CompatSchemasByApi[api as keyof typeof CompatSchemasByApi];
  if (
    known_fields_only &&
    Object.keys(value).some((key) => !Object.hasOwn(schema.properties ?? {}, key))
  )
    return false;
  return check_schema(schema as TSchema, value);
}
