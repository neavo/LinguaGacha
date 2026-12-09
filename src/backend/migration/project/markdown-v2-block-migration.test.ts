import { describe, expect, it, vi } from "vitest";

import type { MutableJsonRecord } from "../../../domain/json";
import type { ProjectDatabaseAccess } from "../../database/database-operations";
import { MarkdownV2BlockMigration } from "./markdown-v2-block-migration";

function legacy_item(
  id: number,
  row: number,
  src: string,
  overrides: MutableJsonRecord = {},
): MutableJsonRecord {
  return {
    id,
    src,
    dst: "",
    row,
    file_type: "MD",
    file_path: "demo.md",
    text_type: "MD",
    status: "NONE",
    ...overrides,
  };
}

function create_db(initial_items: MutableJsonRecord[], initial_meta: MutableJsonRecord = {}) {
  let items = structuredClone(initial_items);
  const meta = structuredClone(initial_meta);
  const bumped: string[][] = [];
  const database = {
    set_asset_file_type: vi.fn(),
    get_all_items: vi.fn(() => structuredClone(items)),
    get_all_meta: vi.fn(() => structuredClone(meta)),
    set_items: vi.fn((_p: string, next: MutableJsonRecord[]) => {
      let next_id = Math.max(0, ...next.map((i) => Number(i["id"] ?? 0))) + 1;
      items = structuredClone(next).map((i) => ({ ...i, id: i["id"] ?? next_id++ }));
      return items.map((i) => Number(i["id"]));
    }),
    upsert_meta_entries: vi.fn((_p: string, entries: MutableJsonRecord) =>
      Object.assign(meta, structuredClone(entries)),
    ),
    bump_section_revisions: vi.fn((_p: string, sections: string[]) => bumped.push([...sections])),
  };
  return {
    database,
    items: () => structuredClone(items),
    meta: () => structuredClone(meta),
    bumped,
  };
}

describe("MarkdownV2BlockMigration", () => {
  it("将 V1 逐行迁移为 V2 块、聚合各类状态并保留链接/data URI/其它文件与 meta，且二次执行幂等", () => {
    const data_uri = "data:image/png;base64,AAAA";
    const fixture = create_db(
      [
        legacy_item(1, 0, "# [甲](https://a.example) [乙](https://b.example)", {
          dst: "[B](https://b.example) [A](https://changed.example)",
          status: "PROCESSED",
        }),
        legacy_item(2, 1, "", { status: "EXCLUDED" }),
        legacy_item(3, 2, "段落第一行", { dst: "First", status: "PROCESSED" }),
        legacy_item(4, 3, "段落第二行", { dst: "Second", status: "PROCESSED" }),
        legacy_item(5, 4, "", { status: "EXCLUDED" }),
        legacy_item(6, 5, "```ts", { status: "EXCLUDED" }),
        legacy_item(7, 6, "const value = 1;", { dst: "const value = 2;", status: "EXCLUDED" }),
        legacy_item(8, 7, "```", { status: "NONE" }),
        legacy_item(9, 8, "", { status: "EXCLUDED" }),
        legacy_item(10, 9, `![封面](${data_uri})`, { status: "EXCLUDED" }),
        {
          id: 50,
          src: "保留",
          dst: "",
          row: 0,
          file_type: "TXT",
          file_path: "keep.txt",
          status: "NONE",
        },
      ],
      { translation_extras: { total_tokens: 42 } },
    );
    const migration = new MarkdownV2BlockMigration();
    for (const write of migration.build_writes("demo.lg", fixture.items())) {
      write(fixture.database as unknown as ProjectDatabaseAccess);
    }

    const md = fixture.items().filter((i) => i["file_path"] === "demo.md");
    expect(md).toMatchObject([
      {
        id: 1,
        dst: "[B](https://b.example) [A](https://changed.example)",
        file_type: "MD_V2",
        status: "PROCESSED",
      },
      { id: 3, src: "段落第一行\n段落第二行", dst: "First\nSecond", status: "PROCESSED" },
      {
        id: 6,
        src: "```ts\nconst value = 1;\n```",
        dst: "```ts\nconst value = 2;\n```",
        status: "RULE_SKIPPED",
      },
      { id: 10, src: `![封面](${data_uri})`, dst: "", status: "NONE" },
    ]);
    expect(fixture.items()).toContainEqual(expect.objectContaining({ id: 50, src: "保留" }));
    expect(fixture.meta()["translation_extras"]).toEqual({ total_tokens: 42 });
    expect(fixture.bumped).toEqual([["files", "items"]]);
    expect(migration.build_writes("demo.lg", fixture.items())).toEqual([]);

    // 状态聚合：RULE_SKIPPED / LANGUAGE_SKIPPED / 混合 NONE / 混合 PROCESSED+RULE_SKIPPED / 重复保留各自译文
    const agg = create_db([
      legacy_item(1, 0, "规1", { status: "RULE_SKIPPED" }),
      legacy_item(2, 1, "规2", { status: "RULE_SKIPPED" }),
      legacy_item(3, 2, "", { status: "EXCLUDED" }),
      legacy_item(4, 3, "语1", { status: "LANGUAGE_SKIPPED" }),
      legacy_item(5, 4, "", { status: "EXCLUDED" }),
      legacy_item(6, 5, "未1", { status: "PROCESSED", dst: "Done" }),
      legacy_item(7, 6, "未2", { status: "NONE" }),
      legacy_item(8, 7, "", { status: "EXCLUDED" }),
      legacy_item(9, 8, "混1", { status: "PROCESSED", dst: "Mixed" }),
      legacy_item(10, 9, "混2", { status: "RULE_SKIPPED" }),
      legacy_item(11, 10, "", { status: "EXCLUDED" }),
      legacy_item(12, 11, "重复", { status: "PROCESSED", dst: "Another" }),
    ]);
    for (const write of migration.build_writes("demo.lg", agg.items())) {
      write(agg.database as unknown as ProjectDatabaseAccess);
    }
    expect(agg.items().map((i) => i["status"])).toEqual([
      "RULE_SKIPPED",
      "LANGUAGE_SKIPPED",
      "NONE",
      "PROCESSED",
      "PROCESSED",
    ]);
    expect(agg.items().at(-1)).toMatchObject({ id: 12, dst: "Another" });
  });

  it("非连续/重复 row 或损坏正文在生成 write 前拒绝并保持旧事实", () => {
    for (const [items, reason] of [
      [[legacy_item(1, 0, "一"), legacy_item(2, 2, "二")], "rows must be unique and contiguous"],
      [[legacy_item(1, 0, "一"), legacy_item(2, 0, "二")], "rows must be unique and contiguous"],
      [[{ ...legacy_item(1, 0, "一"), src: null }], "src is not readable text"],
    ] as Array<[MutableJsonRecord[], string]>) {
      const fixture = create_db(items);
      const before = fixture.items();
      expect(() => new MarkdownV2BlockMigration().build_writes("demo.lg", before)).toThrow(
        expect.objectContaining({ message: expect.stringContaining(reason) }),
      );
      expect(fixture.items()).toEqual(before);
    }
  });
});
