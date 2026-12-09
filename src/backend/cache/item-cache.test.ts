import { describe, expect, it } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import { ItemCache } from "./item-cache";

function create_item(
  item_id: number,
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id,
    src: "",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: item_id,
    file_type: "TXT",
    file_path: "a.txt",
    status: "NONE",
    ...overrides,
  };
}

describe("ItemCache", () => {
  it("克隆隔离条目索引，增量更新译文并保留既有顺序", () => {
    const cache = new ItemCache();
    cache.replace([
      create_item(1, { src: "A" }),
      create_item(2, { src: "B" }),
      create_item(3, { file_path: "b.txt", src: "C" }),
    ]);
    cache.readItems()[0]!.src = "mutated";
    expect(cache.size()).toBe(3);
    expect(cache.readItem(1)?.src).toBe("A");

    cache.applyChange({
      mode: "delta",
      records: [create_item(1, { src: "A", dst: "译文 A", status: "PROCESSED" })],
    });
    cache.applyChange({
      mode: "delta",
      records: [
        create_item(3, { file_path: "c.txt", src: "C", dst: "译文 C" }),
        create_item(4, { file_path: "c.txt", src: "D", dst: "译文 D" }),
      ],
    });

    expect(cache.readItems().map((item) => item.item_id)).toEqual([1, 2, 3, 4]);
    expect(cache.readItem(1)).toMatchObject({
      item_id: 1,
      file_path: "a.txt",
      dst: "译文 A",
      status: "PROCESSED",
    });
  });
});
