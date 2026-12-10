import type { Database } from "node:sqlite";

/** `.lg` 工程数据库自有的业务表集合；重置对话存储时保留这组表并清空其余 SDK 表。 */
export const PROJECT_BUSINESS_TABLES: ReadonlySet<string> = new Set([
  "knowledge",
  "meta",
  "agent_chats",
  "assets",
  "items",
  "rules",
]);

/** 当前 `.lg` 工程全部业务表与索引的幂等建表入口，新库初始化与旧库补表共用同一契约。 */
export function ensure_current_project_schema(db: Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge (
        path TEXT PRIMARY KEY,
        text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_chats (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL CHECK (json_valid(data))
      );
      CREATE TABLE IF NOT EXISTS assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        file_type TEXT NOT NULL DEFAULT 'NONE',
        sort_order INTEGER NOT NULL DEFAULT 0,
        data BLOB NOT NULL,
        original_size INTEGER NOT NULL,
        compressed_size INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        data TEXT NOT NULL
      );
      DROP INDEX IF EXISTS idx_assets_path;
      CREATE INDEX IF NOT EXISTS idx_rules_type ON rules(type);
  `);
}
