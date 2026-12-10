import { run_item_name_text_migration } from "./database/item-name-text-migration";
import { run_item_duplicated_status_migration } from "./database/item-duplicated-status-migration";
import { run_item_error_status_migration } from "./database/item-error-status-migration";
import { update_project_file_version } from "../database/project-file-version";
import { ensure_current_project_schema } from "../database/project-schema";
import { run_asset_file_type_migration } from "./database/asset-file-type-migration";
import { run_renpy_rpy_file_type_migration } from "./database/renpy-rpy-file-type-migration";
import type { Database } from "node:sqlite";
import type { DatabaseWritebackMigration } from "./migration-types";
import { JsonTool } from "../../shared/utils/json-tool";
import { row_text } from "./migration-row";
import { run_project_schema_migration } from "./database/project-schema-migration";
import { run_project_item_public_contract_migration } from "./database/project-item-public-contract-migration";
import { run_project_item_stable_metadata_migration } from "./database/project-item-stable-metadata-migration";
import { run_project_rule_storage_migration } from "./database/project-rule-storage-migration";
import { run_quality_rule_entry_identity_migration } from "./database/quality-rule-entry-identity-migration";
import { run_trans_item_metadata_migration } from "./database/trans-item-metadata-migration";

// 已发布迁移的 ID 和顺序属于升级契约，新迁移只追加到末尾。
const DATABASE_WRITEBACK_MIGRATIONS: readonly DatabaseWritebackMigration[] = [
  { id: "project-rule-storage", run: run_project_rule_storage_migration },
  { id: "quality-rule-entry-identity", run: run_quality_rule_entry_identity_migration },
  { id: "project-item-stable-metadata", run: run_project_item_stable_metadata_migration },
  { id: "trans-item-metadata", run: run_trans_item_metadata_migration },
  { id: "project-item-public-contract", run: run_project_item_public_contract_migration },
  { id: "asset-file-type", run: run_asset_file_type_migration },
  { id: "renpy-rpy-file-type", run: run_renpy_rpy_file_type_migration },
  { id: "item-name-text", run: run_item_name_text_migration },
  { id: "item-error-status", run: run_item_error_status_migration },
  { id: "item-duplicated-status", run: run_item_duplicated_status_migration },
];
export const PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY =
  "applied_writeback_migrations";

/** 新库没有历史数据。在调用者的创建事务中登记当前结构及全部写回版本。 */
export function initialize_new_project_database(db: Database, current_app_version: string): void {
  ensure_current_project_schema(db);
  update_project_file_version(db, current_app_version);
  write_applied_writeback_migration_ids(
    db,
    DATABASE_WRITEBACK_MIGRATIONS.map(({ id }) => id),
  );
}

/** 打开准备先补结构，再执行逐项原子写回。完成标记与数据在同一事务保存。 */
export function run_project_database_migrations(
  db: Database,
  current_app_version: string,
  writeback_migrations: readonly DatabaseWritebackMigration[] = DATABASE_WRITEBACK_MIGRATIONS,
): void {
  run_in_transaction(db, () => {
    run_project_schema_migration(db);
    update_project_file_version(db, current_app_version);
  });
  const writeback_ids = writeback_migrations.map(({ id }) => id);
  const applied_ids = read_applied_writeback_migration_ids(db);
  for (const migration of writeback_migrations) {
    if (applied_ids.has(migration.id)) continue;
    run_in_transaction(db, () => {
      migration.run(db);
      update_project_file_version(db, current_app_version);
      applied_ids.add(migration.id);
      write_applied_writeback_migration_ids(
        db,
        writeback_ids.filter((id) => applied_ids.has(id)),
      );
    });
  }
}

/**
 * 读取已完成迁移 id。损坏或旧格式值视为未执行，让幂等迁移重新修正项目事实。
 */
function read_applied_writeback_migration_ids(db: Database): Set<string> {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY);
  if (row === undefined) {
    return new Set<string>();
  }
  try {
    const value = JsonTool.parseStrict<unknown>(row_text(row, "value"));
    return Array.isArray(value)
      ? new Set(value.filter((entry): entry is string => typeof entry === "string"))
      : new Set<string>();
  } catch {
    return new Set<string>();
  }
}

/**
 * 按执行顺序保存迁移 ID，便于核对持久化标记。
 */
function write_applied_writeback_migration_ids(
  db: Database,
  writeback_ids: readonly string[],
): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
    JsonTool.stringifyStrict(writeback_ids),
  );
}

/**
 * 单项结构迁移或数据写回原子提交，失败时回滚并保留原始异常。
 */
function run_in_transaction(db: Database, callback: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    callback();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 回滚失败时保留原始异常，避免掩盖真正的迁移错误
    }
    throw error;
  }
}
