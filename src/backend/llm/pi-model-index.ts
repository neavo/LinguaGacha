import { is_json_record } from "../../domain/json";
import {
  ModelInputLimitsSchema,
  ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { CompatSchemasByApi } from "@earendil-works/pi-ai/providers/compat-schema";
import { compile, type JsonSchema, type Validator } from "@earendil-works/pi-schema";

import type { Api, Model as PiModel } from "@earendil-works/pi-ai";

/** 目录只提供能力事实，请求身份和价格由各自消费方决定。 */
export type PiCatalogModel = Readonly<
  Pick<
    PiModel<Api>,
    | "id"
    | "provider"
    | "api"
    | "reasoning"
    | "contextWindow"
    | "maxTokens"
    | "thinkingLevelMap"
    | "compat"
    | "inputLimits"
  > & { name?: string; input?: readonly ("text" | "image")[] }
>;

/** 枚举和匹配共用同一份目录，分组保留同名模型的供应商差异。 */
export type PiModelIndex = Readonly<{
  models: readonly PiCatalogModel[];
  match_models(configured_id: string): readonly PiCatalogModel[];
}>;

/** 剥离命名空间前缀，提取最后一个 `/` 之后的有效模型 ID（小写）。 */
function extract_effective_model_id(id: string): string {
  const trimmed = id.trim();
  const slash = trimmed.lastIndexOf("/");
  return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
}

/** 发布目录时按有效模型 ID 分组保留全部供应商记录，供容量聚合与分级思考选择共用。 */
export function create_pi_model_index(models: readonly PiCatalogModel[]): PiModelIndex {
  const aliases = new Map<string, readonly PiCatalogModel[]>(); // 当前目录有效期内复用别名扫描结果。
  const by_id = new Map<string, PiCatalogModel[]>();
  for (const model of models) {
    const id = extract_effective_model_id(model.id);
    if (id === "") continue;
    const matches = by_id.get(id);
    if (matches === undefined) by_id.set(id, [model]);
    else matches.push(model);
  }
  return {
    models,
    /** 优先使用精确分组，只有未命中的型号才扫描别名。 */
    match_models(configured_id) {
      const id = extract_effective_model_id(configured_id);
      const known = by_id.get(id) ?? aliases.get(id);
      if (known) return known;
      const matches = match_model_id(id, by_id);
      if (aliases.size >= MODEL_ALIAS_CACHE_LIMIT) aliases.delete(aliases.keys().next().value!);
      aliases.set(id, matches);
      return matches;
    },
  };
}

/** 别名须命中有分隔边界的最长且唯一模型 ID。 */
function match_model_id(
  normalized_id: string,
  by_id: ReadonlyMap<string, PiCatalogModel[]>,
): readonly PiCatalogModel[] {
  if (normalized_id === "") return [];

  let longest_length = 0;
  let matches: readonly PiCatalogModel[] = [];
  for (const [id, models] of by_id) {
    if (id.length < longest_length || !contains_model_id(normalized_id, id)) continue;
    matches = id.length === longest_length ? [] : models; // 同长度冲突可由后续更长的命中消解
    longest_length = id.length;
  }
  return matches;
}

const MODEL_ALIAS_CACHE_LIMIT = 256; // 别名查询 LRU 缓存上限，避免未知 ID 无限增长
const MODEL_ID_WORD_CHARACTER = /[a-z0-9]/u; // 构成模型名主体的词内字符

/** 字母数字属于模型名，其他字符构成名称匹配边界。 */
function contains_model_id(configured_id: string, id: string): boolean {
  let offset = configured_id.indexOf(id);
  while (offset >= 0) {
    const before = configured_id[offset - 1] ?? "";
    const after = configured_id[offset + id.length] ?? "";
    if (!MODEL_ID_WORD_CHARACTER.test(before) && !MODEL_ID_WORD_CHARACTER.test(after)) return true;
    offset = configured_id.indexOf(id, offset + 1);
  }
  return false;
}

type ObjectJsonSchema = Exclude<JsonSchema, boolean>; // `WeakMap` 键仅接受对象形态的 JSON Schema
const PI_SCHEMA_VALIDATORS = new WeakMap<ObjectJsonSchema, Validator>(); // 按上游 Schema 实例复用已编译校验器

/** 直接使用 `pi-schema` 编译并缓存上游 Schema，避免跨库强转 TypeBox。 */
function check_pi_schema(schema: ObjectJsonSchema, value: unknown): boolean {
  let validator = PI_SCHEMA_VALIDATORS.get(schema);
  if (validator === undefined) {
    validator = compile(schema);
    PI_SCHEMA_VALIDATORS.set(schema, validator);
  }
  return validator.check(value);
}

/** 远端目录与本地覆盖沿用同一份 Pi 思考档位定义。 */
export function valid_thinking_level_map(value: unknown): boolean {
  return check_pi_schema(ThinkingLevelMapSchema, value);
}

/** 按 Pi 的输入限制契约校验远端和缓存中的声明。 */
export function valid_input_limits(
  value: unknown,
): value is NonNullable<PiCatalogModel["inputLimits"]> {
  return check_pi_schema(ModelInputLimitsSchema, value);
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
  return check_pi_schema(schema, value);
}
