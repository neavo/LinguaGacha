import type { Database } from "node:sqlite";
import { read_json_string } from "../../../domain/json";
import { JsonTool } from "../../../shared/utils/json-tool";
import { read_migration_items, type ItemMigrationPayload } from "./item-migration";

/**
 * 迁移背景：
 * 旧版导出时为 `DUPLICATED` 条目借用译文。移除该状态后，每条记录需要保存自己的译文。
 *
 * 生效场景：
 * 同文件、同原文、同原名的已完成项中，取主键最小者的译文和译名，并将目标标为 `PROCESSED`。代表可能排在目标之后，因此扫描结束后再回填。
 *
 * 不处理范围：
 * 缺少已完成代表时只将状态改为 `NONE`，保留原有译文和译名。其他状态的条目保持原样。
 */
export function run_item_duplicated_status_migration(db: Database): void {
  const representatives = new Map<string, { dst: string; name_dst: string | null }>();
  const pending: { id: number; data: ItemMigrationPayload; key: string }[] = [];
  for (const { id, data } of read_migration_items(db)) {
    const status = data["status"];
    if (status !== "PROCESSED" && status !== "DUPLICATED") continue;
    const name = data["name_src"];
    const key = JSON.stringify([
      read_json_string(data["file_path"]),
      read_json_string(data["src"]),
      typeof name === "string" && name !== "" ? name : null,
    ]);
    if (status === "DUPLICATED") pending.push({ id, data, key });
    else if (!representatives.has(key))
      representatives.set(key, {
        dst: read_json_string(data["dst"]),
        name_dst: typeof data["name_dst"] === "string" ? data["name_dst"] : null,
      });
  }
  if (pending.length === 0) return;
  const update = db.prepare("UPDATE items SET data = ? WHERE id = ?");
  for (const { id, data, key } of pending) {
    const translation = representatives.get(key);
    if (translation === undefined) data["status"] = "NONE";
    else Object.assign(data, translation, { status: "PROCESSED" });
    update.run(JsonTool.stringifyStrict(data), id);
  }
}
