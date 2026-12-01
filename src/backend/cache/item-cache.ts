import type { ProjectItemPublicRecord } from "../../domain/item";
import type { ProjectCommittedItems } from "../project/project-committed-change";

/**
 * ItemCache 维护按数据库顺序插入的 item 主索引。
 */
export class ItemCache {
  private items_by_id = new Map<number, ProjectItemPublicRecord>(); // 保留数据库主键顺序，读取时隔离顶层记录。

  /**
   * before_read 由 ProjectCache 注入，用来在读取前恢复缓存。
   */
  public constructor(private readonly before_read: () => void = () => undefined) {}

  /**
   * 用完整 item 快照重建索引。
   */
  public replace(item_records: readonly ProjectItemPublicRecord[]): void {
    const next_items_by_id = new Map<number, ProjectItemPublicRecord>();
    for (const item of item_records) {
      next_items_by_id.set(item.item_id, { ...item });
    }
    this.items_by_id = next_items_by_id;
  }

  /**
   * 应用已提交的完整替换或规范行增量。
   */
  public applyChange(change: ProjectCommittedItems): void {
    if (change.mode === "full") {
      this.replace(change.records);
      return;
    }

    for (const record of change.records) this.items_by_id.set(record.item_id, { ...record });
  }

  /**
   * 读取全部 item，返回浅克隆数组。
   */
  public readItems(): ProjectItemPublicRecord[] {
    this.before_read();
    return Array.from(this.items_by_id.values(), (item) => ({ ...item }));
  }

  /**
   * 按 item_id 读取单条记录，未命中返回 null。
   */
  public readItem(item_id: number): ProjectItemPublicRecord | null {
    this.before_read();
    const item = this.items_by_id.get(item_id);
    return item === undefined ? null : { ...item };
  }

  /**
   * 返回当前缓存中有效 item 数量。
   */
  public size(): number {
    return this.items_by_id.size;
  }
}
