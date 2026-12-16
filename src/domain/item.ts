import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { JSON_VALUE_SCHEMA } from "./json-schema";
import { read_json_record, read_json_integer, read_json_string } from "./json";

import {
  ITEM_FILE_TYPES,
  ITEM_MANUAL_STATUSES,
  ITEM_STATUSES,
  normalize_item_status,
  normalize_item_file_type,
} from "./item-kinds";
export * from "./item-kinds";

const ITEM_NAME_SCHEMA = Type.Union([Type.String(), Type.Null()]); // 说话人姓名，无姓名时为 `null`。
/** 条目形状共用业务字段，身份和行号由各自边界补充。 */
const ITEM_BUSINESS_SCHEMA = Type.Object({
  src: Type.String(), // 正文原文。
  dst: Type.String(), // 正文译文，空字符串在生成时结合状态和格式处理。
  name_src: ITEM_NAME_SCHEMA, // 仅承载参与翻译的当前姓名原文，格式附加信息留在源资产。
  name_dst: ITEM_NAME_SCHEMA, // 仅承载参与翻译的当前姓名译文，避免格式结构进入翻译、校对与继承。
  extra_field: JSON_VALUE_SCHEMA, // 随条目持久化的格式私有扩展数据。
  tag: Type.String(), // 格式标签或资产内部定位信息。
  file_type: Type.Enum(ITEM_FILE_TYPES), // 解析来源格式，决定导出处理器。
  file_path: Type.String(), // 工程内相对路径，对应原始资产。
  status: Type.Enum(ITEM_STATUSES, {
    description:
      "`NONE` 待翻译、`PROCESSED` 已完成、`EXCLUDED` 人工排除、`RULE_SKIPPED` 规则跳过、`LANGUAGE_SKIPPED` 语言预过滤跳过。",
  }),
});
/** 格式解析尚未分配身份，迁移也可使用临时身份。 */
const ITEM_SCHEMA = Type.Object({
  id: Type.Optional(Type.Integer()), // 解析时可缺省，迁移可使用临时身份。
  ...ITEM_BUSINESS_SCHEMA.properties,
  row: Type.Integer(), // 格式处理器提供的条目位置，用于排序和写回。
});
/** 已持久化条目的存储结构，主键与位置字段使用 `id` / `row`。 */
const PROJECT_ITEM_PERSISTENT_SCHEMA = Type.Object({
  ...ITEM_BUSINESS_SCHEMA.properties,
  id: Type.Integer({ minimum: 1 }), // 已持久化条目的数据库主键。
  row: ITEM_SCHEMA.properties.row, // 持久定位字段，保留格式处理器的位置语义。
});
/** 公开 API 与前端消费的条目结构，主键与位置字段使用 `item_id` / `row_number`。 */
export const PROJECT_ITEM_PUBLIC_SCHEMA = Type.Object({
  ...ITEM_BUSINESS_SCHEMA.properties,
  item_id: PROJECT_ITEM_PERSISTENT_SCHEMA.properties.id, // 公开条目主键，对应存储字段 `id`。
  row_number: ITEM_SCHEMA.properties.row, // 公开定位字段，对应存储字段 `row`。
});
/** 完整替换也接受待分配身份的条目，已提供的身份必须是正整数。 */
export const PROJECT_ITEM_WRITE_SCHEMA = Type.Object({
  ...PROJECT_ITEM_PERSISTENT_SCHEMA.properties,
  id: Type.Optional(PROJECT_ITEM_PERSISTENT_SCHEMA.properties.id), // 新条目可由数据库分配主键。
});
/** 人工编辑提交当前姓名字符串。 */
export const PROJECT_ITEM_MANUAL_UPDATE_SCHEMA = Type.Object(
  {
    dst: Type.Optional(ITEM_BUSINESS_SCHEMA.properties.dst), // 人工确认的正文译文，允许空字符串。
    name_dst: Type.Optional(Type.String()), // 当前姓名的人工译文。
    status: Type.Optional(
      Type.Enum(ITEM_MANUAL_STATUSES, {
        description:
          "显式人工状态（`NONE` 待翻译、`PROCESSED` 已完成、`EXCLUDED` 人工排除），优先于译文变化触发的默认完成状态。",
      }),
    ),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type Item = Static<typeof ITEM_SCHEMA>;
export type ItemNameField = Static<typeof ITEM_NAME_SCHEMA>;
export type ProjectItemPublicRecord = Static<typeof PROJECT_ITEM_PUBLIC_SCHEMA>;
export type ProjectItemPersistentRecord = Static<typeof PROJECT_ITEM_PERSISTENT_SCHEMA>;

const PROJECT_ITEM_PUBLIC_VALIDATOR = Compile(PROJECT_ITEM_PUBLIC_SCHEMA); // 复用编译结果，避免逐条解释格式私有数据。
/** 缺省条目的字段基线，供解析与历史 JSON 补全。 */
const DEFAULT_ITEM: Omit<Item, "id"> = {
  src: "",
  dst: "",
  name_src: null,
  name_dst: null,
  extra_field: "",
  tag: "",
  row: 0,
  file_type: "NONE",
  file_path: "",
  status: "NONE",
};
/** 格式输入与历史 JSON 在此补齐字段，已收窄的内部条目直接传递。 */
export function create_item(payload: unknown = {}): Item {
  const record = read_json_record(payload);
  const src = read_json_string(record["src"], DEFAULT_ITEM.src);
  const file_type = normalize_item_file_type(record["file_type"]);
  return {
    ...(record["id"] === undefined ? {} : { id: read_json_integer(record["id"], 0) }),
    src,
    dst: read_json_string(record["dst"], DEFAULT_ITEM.dst),
    name_src: typeof record["name_src"] === "string" ? record["name_src"] : null,
    name_dst: typeof record["name_dst"] === "string" ? record["name_dst"] : null,
    extra_field: record["extra_field"] ?? DEFAULT_ITEM.extra_field,
    tag: read_json_string(record["tag"], DEFAULT_ITEM.tag),
    row: read_json_integer(record["row"] ?? record["row_number"], DEFAULT_ITEM.row),
    file_type,
    file_path: read_json_string(record["file_path"], DEFAULT_ITEM.file_path),
    status: normalize_item_status(record["status"]),
  };
}
/** 字段名转换只发生在公开与存储边界。 */
export function build_project_item_public_record(item: Item): ProjectItemPublicRecord {
  const { id, row, ...fields } = item;
  return {
    ...fields,
    item_id: id ?? 0,
    row_number: row,
  };
}

// 完整公开 DTO 必须携带全部持久字段。缺失字段由迁移补齐。
export function collect_project_item_missing_public_fields(value: unknown): string[] {
  const record = read_json_record(value);
  const public_record: Record<string, unknown> = {
    ...record,
    item_id: record["item_id"] ?? record["id"],
    row_number: record["row_number"] ?? record["row"],
  };
  return PROJECT_ITEM_PUBLIC_SCHEMA.required!.filter((field) => public_record[field] === undefined);
}

// API 和项目 query 只使用 item_id/row_number，id/row 只在边界转换时短暂出现
export function normalize_project_item_public_record(
  value: unknown,
): ProjectItemPublicRecord | null {
  const record = read_json_record(value);
  if (collect_project_item_missing_public_fields(record).length > 0) {
    return null;
  }
  const item_id = read_json_integer(record["item_id"] ?? record["id"], 0);
  if (!Number.isInteger(item_id) || item_id <= 0) {
    return null;
  }
  if (
    ![record["name_src"], record["name_dst"]].every(
      (name) => name === null || typeof name === "string",
    )
  )
    return null;
  const item = create_item({
    ...record,
    id: item_id,
    row: record["row"] ?? record["row_number"],
  });
  const public_record = build_project_item_public_record(item);
  return PROJECT_ITEM_PUBLIC_VALIDATOR.Check(public_record) ? public_record : null;
}

/** 全量写库入口按主键稳定排序并将公开 DTO 转回持久字段，避免页面层手写 `id`/`row` 映射。 */
export function build_project_item_persistent_records(
  items: Record<string, ProjectItemPublicRecord>,
): ProjectItemPersistentRecord[] {
  return Object.values(items)
    .sort((left, right) => left.item_id - right.item_id)
    .map(build_project_item_persistent_record);
}

/**
 * 已通过公开 DTO 边界的单条 item 只负责字段名转换。
 */
function build_project_item_persistent_record(
  public_record: ProjectItemPublicRecord,
): ProjectItemPersistentRecord {
  const { item_id, row_number, ...fields } = public_record;
  return {
    ...fields,
    id: item_id,
    row: row_number,
  };
}
