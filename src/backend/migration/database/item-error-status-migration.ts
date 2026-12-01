import type { Database } from "node:sqlite";
import { write_item_migration } from "./item-migration";

/**
 * 迁移背景：
 * 旧工程用 `ERROR` 记录翻译失败，现行流程将这些条目作为待翻译项重试。
 *
 * 生效场景：
 * 升级时将仍为 `ERROR` 的条目改为 `NONE`。
 *
 * 不处理范围：
 * 只更新条目状态，保留已有译文、译名和格式私有字段。
 */
export function run_item_error_status_migration(db: Database): void {
  write_item_migration(db, (data) => {
    const changed = data["status"] === "ERROR";
    if (changed) data["status"] = "NONE";
    return { data, changed };
  });
}
