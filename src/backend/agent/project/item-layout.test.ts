import { describe, expect, it } from "vitest";
import { inspectItemLayout } from "./item-layout";

describe("工程条目结构与分组概览", () => {
  it("按规模自动均分连续分组，汇总文件、状态与说话人分布并截断长预览", async () => {
    const long_body = "🌙".repeat(68); // 加上行号和空格正好 72 个码点
    const pad = "一二三四五六七八九十".repeat(600); // 6,000 字/条，10 条共 60,000+ 字 → 自动 2 组
    const rows = [
      { item_id: 1, file_path: "a.txt", src: "   ", name_src: "", status: "EXCLUDED" },
      ...Array.from({ length: 10 }, (_, idx) => {
        const item_id = idx + 2;
        const file_path = idx < 4 ? "a.txt" : "b.txt";
        return {
          item_id,
          file_path,
          src: `行${String(item_id).padStart(2, "0")}\n${long_body}${pad}`,
          name_src: idx < 2 ? "角色甲" : idx === 4 ? "角色乙" : null,
          status: idx < 4 ? "NONE" : "PROCESSED",
        };
      }),
    ];
    async function* stream() {
      yield* rows;
    }

    const summary = await inspectItemLayout(stream());

    expect(summary.total_items).toBe(11);
    expect(summary.non_empty_items).toBe(10);
    expect(summary.file_count).toBe(2);
    expect(summary.status_counts).toEqual({ EXCLUDED: 1, NONE: 4, PROCESSED: 6 });
    expect(summary.name_src_distinct).toBe(2);
    expect(summary.top_name_src).toEqual([
      { name: "角色甲", count: 2 },
      { name: "角色乙", count: 1 },
    ]);
    expect(summary.top_files.map((f) => f.file_path)).toEqual(["b.txt", "a.txt"]);
    expect(summary.groups).toHaveLength(2);
    expect(summary.groups[0]).toMatchObject({
      group_id: 1,
      start_item_id: 2,
      end_item_id: 6,
      non_empty_items: 5,
    });
    expect(summary.groups[0]!.head_preview).toHaveLength(4);
    expect(summary.groups[0]!.head_preview[0]).toEqual({
      item_id: 2,
      file_path: "a.txt",
      name_src: "角色甲",
      src: `行02 ${long_body}…`,
    });
    expect(summary.groups[0]!.mid_preview.map((line) => line.item_id)).toEqual([6]);
    expect(summary.groups[1]).toMatchObject({
      group_id: 2,
      start_item_id: 7,
      end_item_id: 11,
      non_empty_items: 5,
    });
  });

  it.each([
    { sizes: [24_000, 24_000, 2_000], expected: [24_000, 26_000] },
    // 首组只取一条更接近均值，但会迫使后两组之一容纳 60,000 字。
    { sizes: [30_000, 15_000, 45_000, 15_000], expected: [45_000, 45_000, 15_000] },
  ])("连续切分 $sizes 时尽量缩短最长组", async ({ sizes, expected }) => {
    const rows = sizes.map((chars, index) => ({
      item_id: index + 1,
      file_path: "book.txt",
      src: "字".repeat(chars),
    }));
    const { groups } = await inspectItemLayout(rows);
    expect(groups.map((group) => group.chars)).toEqual(expected);
  });

  it("按非空条目数与字符规模自动确定 1..4 组，极端长条目下仍为每组保留非空条目", async () => {
    const make_items = (count: number, chars_per_item: number) =>
      Array.from({ length: count }, (_, i) => ({
        item_id: i + 1,
        file_path: "book.txt",
        src: "字".repeat(chars_per_item),
      }));

    expect((await inspectItemLayout(make_items(10, 100))).groups).toHaveLength(1);
    expect((await inspectItemLayout(make_items(1000, 10))).groups).toHaveLength(2);
    expect((await inspectItemLayout(make_items(100, 1500))).groups).toHaveLength(3);

    // 首条极端超长（220,000 字）时，其余 5 条仍按剩余字符均衡切出后 3 组，不出现空组。
    const skewed = [
      { item_id: 1, file_path: "skew.txt", src: "长".repeat(220_000) },
      ...Array.from({ length: 5 }, (_, i) => ({
        item_id: i + 2,
        file_path: "skew.txt",
        src: "短".repeat(100),
      })),
    ];
    const skewed_summary = await inspectItemLayout(skewed);
    expect(skewed_summary.groups).toHaveLength(4);
    expect(skewed_summary.groups.every((g) => g.non_empty_items >= 1)).toBe(true);
    expect(skewed_summary.groups[0]!.non_empty_items).toBe(1);

    // 仅 2 条超长条目（共 300,000 字）时，分组数不得超过非空条目数。
    expect((await inspectItemLayout(make_items(2, 150_000))).groups).toHaveLength(2);
  });

  it("纯空白原文计入文件与状态分布，但不分组", async () => {
    const summary = await inspectItemLayout([
      { item_id: 1, file_path: "empty.txt", src: "  \n", status: "EXCLUDED" },
    ]);
    expect(summary.top_files).toEqual([{ file_path: "empty.txt", items: 1, chars: 0 }]);
    expect(summary.status_counts).toEqual({ EXCLUDED: 1 });
    expect(summary.groups).toEqual([]);
  });
});
