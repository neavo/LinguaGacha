import type { Database } from "node:sqlite";

import { read_json_integer, read_json_string } from "../../../domain/json";
import {
  is_legacy_item_status,
  write_item_migration,
  normalize_migration_file_type,
} from "./item-migration";

/**
 * 迁移背景：
 * 早期工程可能已经完成基础迁移，但仍缺少公开条目契约要求的字段，因此需要独立升级。
 *
 * 生效场景：
 * 在基础条目和 `TRANS` 迁移后补齐公开字段，将旧行号 `row_number` 统一为 `row`。
 *
 * 不处理范围：
 * 保留格式私有数据和未知字段。姓名数组与 `DUPLICATED` 仍按当时的契约读取，由后续迁移转换。
 */
export function run_project_item_public_contract_migration(db: Database): void {
  write_item_migration(db, (item) => {
    const fields = {
      src: read_json_string(item["src"]),
      dst: read_json_string(item["dst"]),
      name_src: normalize_legacy_item_name(item["name_src"]),
      name_dst: normalize_legacy_item_name(item["name_dst"]),
      extra_field: item["extra_field"] === undefined ? "" : item["extra_field"],
      tag: read_json_string(item["tag"]),
      row: read_json_integer(item["row"] ?? item["row_number"], 0),
      file_type: normalize_migration_file_type(item["file_type"]),
      file_path: read_json_string(item["file_path"]),
      status: is_legacy_item_status(item["status"]) ? item["status"] : "NONE",
      skip_internal_filter: item["skip_internal_filter"] === true,
    };
    const changed =
      "row_number" in item || Object.entries(fields).some(([key, value]) => item[key] !== value);
    if (changed) {
      delete item["row_number"];
      Object.assign(item, fields);
    }
    return { data: item, changed };
  });
}

/** 已发布契约允许姓名数组。保留有效数组的引用，使重复升级跳过写回。 */
function normalize_legacy_item_name(value: unknown): string | string[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) {
    if (value.every((entry): entry is string => typeof entry === "string")) return value;
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  return read_json_string(value);
}
