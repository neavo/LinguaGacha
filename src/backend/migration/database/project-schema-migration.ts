import type { Database } from "node:sqlite";

import { ensure_current_project_schema } from "../../database/project-schema";
import { row_number, row_text } from "../migration-row";

/**
 * 迁移背景：
 * 旧 `.lg` 工程可能缺少当前业务表或 `assets.sort_order`、`assets.file_type` 列。
 *
 * 生效场景：
 * `ProjectDatabase` 正式打开准备时执行，先按当前契约补齐缺失表，再为旧库补齐缺失列。
 *
 * 不处理范围：
 * 本文件只补历史物理结构，不拥有当前表契约，也不写业务版本标记。
 */
export function run_project_schema_migration(db: Database): void {
  ensure_current_project_schema(db);
  const asset_columns = new Set(
    db
      .prepare("PRAGMA table_info(assets)")
      .all()
      .map((row) => row_text(row, "name")),
  );
  if (!asset_columns.has("sort_order")) backfill_asset_sort_order_column(db);
  if (!asset_columns.has("file_type"))
    db.exec("ALTER TABLE assets ADD COLUMN file_type TEXT NOT NULL DEFAULT 'NONE'");
}

/**
 * 旧 assets 表缺少 sort_order 时，用自增 id 顺序还原稳定导入顺序。
 */
function backfill_asset_sort_order_column(db: Database): void {
  db.exec("ALTER TABLE assets ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
  const rows = db.prepare("SELECT id FROM assets ORDER BY id").iterate();
  const statement = db.prepare("UPDATE assets SET sort_order = ? WHERE id = ?");
  let index = 0;
  for (const row of rows) {
    statement.run(index++, row_number(row, "id"));
  }
}
