import type { Database } from "node:sqlite";
import { is_json_record } from "../../../domain/json";
import { JsonTool } from "../../../shared/utils/json-tool";
import { row_number, row_text } from "../migration-row";

// 固定已发布 `.lg` 的条目类型，避免新增解析器改写历史升级结果。
const LEGACY_ITEM_FILE_TYPES = new Set<string>([
  "NONE",
  "MD",
  "MD_V2",
  "TXT",
  "SRT",
  "ASS",
  "VTT",
  "LRC",
  "EPUB",
  "XLSX",
  "WOLFXLSX",
  "RENPY",
  "TRANS",
  "KVJSON",
  "MESSAGEJSON",
]);
const LEGACY_ITEM_STATUSES = new Set<string>([
  "NONE",
  "PROCESSED",
  "EXCLUDED",
  "RULE_SKIPPED",
  "LANGUAGE_SKIPPED",
  "DUPLICATED",
]); // 固定已发布值域，后续状态升级由独立迁移承担。

export function is_legacy_item_status(value: unknown): boolean {
  return typeof value === "string" && LEGACY_ITEM_STATUSES.has(value);
}

export type ItemMigrationPayload = Record<string, unknown>;

/**
 * 损坏 JSON 与非对象载荷保留原文。
 * 转换、序列化和写入错误交给调度入口回滚本项事务。
 */
export function write_item_migration(
  db: Database,
  normalize: (item: ItemMigrationPayload) => { data: ItemMigrationPayload; changed: boolean },
): void {
  const update = db.prepare("UPDATE items SET data = ? WHERE id = ?");
  for (const { id, data } of read_migration_items(db)) {
    const result = normalize(data);
    if (result.changed) update.run(JsonTool.stringifyStrict(result.data), id);
  }
}

/** 按主键顺序读取可迁移的条目，保留损坏的原始记录。 */
export function* read_migration_items(
  db: Database,
): Generator<{ id: number; data: ItemMigrationPayload }> {
  const rows = db.prepare("SELECT id, data FROM items ORDER BY id").iterate();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JsonTool.parseStrict<unknown>(row_text(row, "data"));
    } catch {
      continue; // 保留仍可恢复的原始内容。
    }
    if (!is_json_record(parsed)) continue;
    yield { id: row_number(row, "id"), data: parsed };
  }
}

/** 历史条目只接纳已发布的文件类型，未知值统一归为 `NONE`。 */
export function normalize_migration_file_type(value: unknown): string {
  return typeof value === "string" && LEGACY_ITEM_FILE_TYPES.has(value) ? value : "NONE";
}
