import { describe, expect, it, vi } from "vitest";

import type { MutableJsonRecord } from "../../../domain/json";
import { create_epub_fixture } from "../../../test/epub-fixture";
import { read_zip_fixture, write_zip } from "../../../test/zip-fixture";
import type { ProjectDatabaseAccess } from "../../database/database-operations";
import { EpubAst } from "../../file/epub/epub-ast";
import { EpubRubyBlockTextMigration } from "./epub-ruby-block-text-migration";

function create_migration(items: MutableJsonRecord[], assets: Record<string, Buffer>) {
  const database = {
    get_all_items: vi.fn(() => items),
    read_asset_content: vi.fn(async (_p: string, asset_path: string) => assets[asset_path] ?? null),
    set_items: vi.fn(),
    bump_section_revisions: vi.fn(),
  };
  return { database, migration: new EpubRubyBlockTextMigration(database), items };
}

describe("EpubRubyBlockTextMigration", () => {
  it("仅转换旧 ruby 条目为 block_text（支持摘要匹配），保留普通段落与附加字段并 bump items", async () => {
    const zip = read_zip_fixture(await create_epub_fixture("正文"));
    zip.set(
      "OPS/chapter.xhtml",
      '<html><body>新增正文<p>既有段落</p><p><ruby class="c">宝<rt>ほう</rt>條<rt>じょう</rt></ruby></p><p><ruby>A <rt>注</rt></ruby> B</p></body></html>',
    );
    const plain = {
      id: 8,
      src: "既有段落",
      dst: "已有译文",
      file_type: "EPUB",
      file_path: "book.epub",
      tag: "OPS/chapter.xhtml",
      row: 0,
      status: "PROCESSED",
    };
    const ruby_src = {
      id: 9,
      src: "宝\n條",
      dst: "宝条",
      name_src: "宝條",
      name_dst: "宝条",
      file_type: "EPUB",
      file_path: "book.epub",
      tag: "OPS/chapter.xhtml",
      row: 1,
      status: "PROCESSED",
      extra_field: {
        note: "保留",
        epub: {
          mode: "slot_per_line",
          doc_path: "OPS/chapter.xhtml",
          block_path: "/html[1]/body[1]/p[2]",
          ruby_clean_candidate: { cleaned_src: "宝條" },
        },
      },
    };
    const ruby_digest = {
      id: 10,
      src: "旧分行",
      dst: "甲乙",
      file_type: "EPUB",
      file_path: "book.epub",
      tag: "OPS/chapter.xhtml",
      row: 2,
      status: "PROCESSED",
      extra_field: {
        epub: {
          mode: "slot_per_line",
          doc_path: "OPS/chapter.xhtml",
          block_path: "/html[1]/body[1]/p[3]",
          ruby_clean_candidate: { cleaned_digest: new EpubAst().sha1_hex("A B") },
        },
      },
    };

    const { database, migration, items } = create_migration([plain, ruby_src, ruby_digest], {
      "book.epub": write_zip(zip),
    });
    for (const write of await migration.build_writes("demo.lg", items)) {
      write(database as unknown as ProjectDatabaseAccess);
    }
    expect(database.set_items.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining(plain),
      expect.objectContaining({
        id: 9,
        src: "宝條",
        dst: "宝条",
        extra_field: {
          note: "保留",
          epub: expect.objectContaining({
            mode: "block_text",
            block_path: "/html[1]/body[1]/p[2]",
          }),
        },
      }),
      expect.objectContaining({
        id: 10,
        src: "A B",
        dst: "甲乙",
        extra_field: { epub: expect.objectContaining({ mode: "block_text" }) },
      }),
    ]);
    expect(database.bump_section_revisions).toHaveBeenCalledWith("demo.lg", ["items"]);
  });

  it("重复块、错误正文、失效路径以及缺失或损坏 EPUB 均跳过迁移并保留旧工程", async () => {
    const asset = await create_epub_fixture("<ruby>A <rt>旧注音</rt></ruby> B");
    const valid_old: MutableJsonRecord = {
      id: 9,
      src: "旧分行",
      dst: "已有译文",
      status: "PROCESSED",
      file_type: "EPUB",
      file_path: "book.epub",
      tag: "OPS/chapter.xhtml",
      extra_field: {
        epub: {
          mode: "slot_per_line",
          doc_path: "OPS/chapter.xhtml",
          block_path: "/html[1]/body[1]/p[1]",
          ruby_clean_candidate: { cleaned_digest: new EpubAst().sha1_hex("A B") },
        },
      },
    };
    const bad_src = structuredClone(valid_old);
    ((bad_src["extra_field"] as MutableJsonRecord)["epub"] as MutableJsonRecord)[
      "ruby_clean_candidate"
    ] = {
      cleaned_src: "错误正文",
      cleaned_digest: new EpubAst().sha1_hex("A B"),
    };
    const bad_path = structuredClone(valid_old);
    ((bad_path["extra_field"] as MutableJsonRecord)["epub"] as MutableJsonRecord)["block_path"] =
      "/html[1]/body[1]/p[2]";

    for (const [items, assets] of [
      [[valid_old, { ...valid_old, id: 10 }], { "book.epub": asset }],
      [[bad_src], { "book.epub": asset }],
      [[valid_old, bad_path], { "book.epub": asset }],
      [[valid_old], {}],
      [[valid_old], { "book.epub": Buffer.from("invalid epub") }],
    ] as Array<[MutableJsonRecord[], Record<string, Buffer>]>) {
      const { migration } = create_migration(items, assets);
      await expect(migration.build_writes("demo.lg", items)).resolves.toEqual([]);
    }
  });
});
