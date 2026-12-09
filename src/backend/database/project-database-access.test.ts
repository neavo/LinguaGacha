import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node:sqlite";

import { afterEach, beforeEach, expect, it } from "vitest";

import { ProjectDatabase } from "./database-operations";
import { ZstdTool } from "./zstd-tool";

let temp_dir: string;
let database: ProjectDatabase;

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-database-access-"));
  database = new ProjectDatabase("1.0.0");
});

afterEach(async () => {
  await database.close();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

async function create_project(name: string): Promise<string> {
  const lg_path = path.join(temp_dir, `${name}.lg`);
  await database.create_project(lg_path);
  return lg_path;
}

it("推进受支持的 section revision（含历史小数基线），并拒绝损坏的规则与提示词载荷", async () => {
  const lg_path = await create_project("revision-rules");
  await database.transaction(lg_path, (w) =>
    w.set_meta(lg_path, "project_runtime_revision.items", "1.8"),
  );
  expect(
    await database.transaction(lg_path, (w) =>
      w.bump_section_revisions(lg_path, ["items", "files", "items", "project"]),
    ),
  ).toEqual({ items: 2, files: 1 });
  expect(await database.get_all_meta(lg_path)).toMatchObject({
    "project_runtime_revision.items": 2,
    "project_runtime_revision.files": 1,
  });

  {
    using db = new Database(lg_path);
    const insert = db.prepare("INSERT INTO rules (type, data) VALUES (?, ?)");
    insert.run("rules_shape", "{}");
    insert.run("text_syntax", "{");
    insert.run("text_shape", '{"text":false}');
  }
  await expect(database.get_rules(lg_path, "rules_shape")).rejects.toMatchObject({
    code: "runtime.internal_invariant",
    cause: expect.any(TypeError),
  });
  await expect(database.get_rule_text(lg_path, "text_syntax")).rejects.toMatchObject({
    code: "runtime.internal_invariant",
    cause: expect.any(SyntaxError),
  });
  await expect(database.get_rule_text(lg_path, "text_shape")).rejects.toMatchObject({
    code: "runtime.internal_invariant",
    cause: expect.any(TypeError),
  });
});

it("维护 asset 排序与内容读写、预览按 id 稳定排序，并兼容读取旧压缩表", async () => {
  const lg_path = await create_project("assets");
  await database.transaction(lg_path, (w) => {
    w.add_asset(lg_path, "chapter-b.txt", Buffer.from("beta"), "TXT", 10);
    w.add_asset(lg_path, "chapter-a.txt", Buffer.from("alpha"), "TXT");
    w.add_asset(lg_path, "cover.bin", Buffer.from("cover"), "NONE", 0);
    w.update_asset_sort_orders(lg_path, ["chapter-a.txt", "cover.bin", "chapter-b.txt"]);
    w.update_asset(lg_path, "chapter-b.txt", Buffer.from("updated-beta"), "TXT");
  });

  expect(await database.get_asset_count(lg_path)).toBe(3);
  expect(await database.get_all_asset_records(lg_path)).toEqual([
    { path: "chapter-a.txt", sort_order: 0, file_type: "TXT" },
    { path: "cover.bin", sort_order: 1, file_type: "NONE" },
    { path: "chapter-b.txt", sort_order: 2, file_type: "TXT" },
  ]);
  expect((await database.read_asset_content(lg_path, "chapter-b.txt"))?.toString()).toBe(
    "updated-beta",
  );
  // 预览列表按稳定插入 id 顺序，不随工作台 sort_order 重排改变。
  expect((await database.read_project_preview(lg_path)).file_paths).toEqual([
    "chapter-b.txt",
    "chapter-a.txt",
    "cover.bin",
  ]);

  const legacy_path = path.join(temp_dir, "legacy-asset.lg");
  const compressed = ZstdTool.compress(Buffer.from("legacy"));
  {
    using db = new Database(legacy_path);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        data BLOB NOT NULL,
        original_size INTEGER NOT NULL,
        compressed_size INTEGER NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO assets (path, data, original_size, compressed_size) VALUES (?, ?, ?, ?)",
    ).run("legacy.txt", compressed, 6, compressed.byteLength);
  }
  expect((await database.read_asset_content(legacy_path, "legacy.txt"))?.toString()).toBe("legacy");
});

it("批量替换与译文补丁保持顺序与持久字段，事务同步规则、meta 与摘要统计", async () => {
  const lg_path = await create_project("items-summary");
  await database.transaction(lg_path, (w) => {
    w.add_asset(lg_path, "chapter.txt", Buffer.from("chapter"), "TXT", 0);
    const ids = w.set_items(lg_path, [
      {
        id: 10,
        file_path: "chapter.txt",
        file_type: "TXT",
        src: "原文",
        dst: "",
        name_src: "原名",
        name_dst: null,
        row: 7,
        extra_field: { speaker: "春" },
        status: "NONE",
      },
      { file_path: "chapter.txt", file_type: "TXT", src: "完成", status: "PROCESSED" },
      { file_path: "chapter.txt", file_type: "TXT", src: "待处理", status: "NONE" },
      { file_path: "chapter.txt", file_type: "TXT", src: "跳过", status: "RULE_SKIPPED" },
    ]);
    expect(ids).toEqual([10, 11, 12, 13]);
    w.patch_item_translation_fields(lg_path, [
      { item_id: 10, next: { dst: "译文", name_dst: "译名", status: "PROCESSED" } },
    ]);
    w.set_rule_text(lg_path, "prompt.translation", "请保持语气");
    w.set_rules(lg_path, "glossary", [{ src: "姫", dst: "公主" }]);
    w.upsert_meta_entries(lg_path, {
      source_language: "JA",
      target_language: "ZH_CN",
      updated_at: "2026-05-16T00:00:00.000Z",
    });
  });

  expect(await database.get_item_count(lg_path)).toBe(4);
  expect(await database.get_items_by_ids(lg_path, [11, 10, 11, 999])).toEqual([
    { id: 11, file_path: "chapter.txt", file_type: "TXT", src: "完成", status: "PROCESSED" },
    {
      id: 10,
      file_path: "chapter.txt",
      file_type: "TXT",
      src: "原文",
      dst: "译文",
      name_src: "原名",
      name_dst: "译名",
      row: 7,
      extra_field: { speaker: "春" },
      status: "PROCESSED",
    },
  ]);
  expect(await database.get_rule_text(lg_path, "prompt.translation")).toBe("请保持语气");
  expect(await database.get_rules(lg_path, "glossary")).toEqual([{ src: "姫", dst: "公主" }]);
  expect(await database.read_project_preview(lg_path)).toMatchObject({
    file_paths: ["chapter.txt"],
    updated_at: "2026-05-16T00:00:00.000Z",
    translation_stats: {
      total_items: 4,
      completed_count: 2,
      pending_count: 1,
      skipped_count: 1,
      completion_percent: 75,
    },
  });
});
