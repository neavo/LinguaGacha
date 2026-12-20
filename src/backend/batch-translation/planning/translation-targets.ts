import type { ItemStatus } from "../../../domain/item";
import type { TextTaskItemRecord } from "../../../shared/text/text-processing";
import { AppError } from "../../../shared/error";
import { read_task_item_id, read_task_item_status } from "../translation-item";

/** 保留完整语境和工程顺序，在执行副本中把选中的目标标为待翻译。 */
export function prepare_translation_targets(
  items: readonly TextTaskItemRecord[],
  item_ids?: readonly number[],
  item_statuses?: readonly ItemStatus[],
): { items: TextTaskItemRecord[]; target_ids: Set<number> } {
  const unmatched = item_ids === undefined ? null : new Set(item_ids); // 只索引指定的 ID，工程条目按主键唯一。
  const statuses = item_statuses === undefined ? null : new Set<string>(item_statuses);
  const target_ids = new Set<number>();
  const prepared = items.map((item) => {
    const id = read_task_item_id(item);
    // 先确认条目存在，再取状态交集。状态不匹配的条目仍属于有效 ID。
    if (unmatched !== null && !unmatched.delete(id)) return item;
    if (statuses !== null && !statuses.has(read_task_item_status(item))) return item;
    target_ids.add(id);
    return {
      ...item,
      status: "NONE",
    };
  });
  if (unmatched?.size) throw new AppError("request.validation_failed");
  return { items: prepared, target_ids };
}
