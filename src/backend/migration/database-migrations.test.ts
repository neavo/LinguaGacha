import { Database } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";

import { JsonTool } from "../../shared/utils/json-tool";
import {
  initialize_new_project_database,
  PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
  run_project_database_migrations,
} from "./database-migrations";
import { run_renpy_rpy_file_type_migration } from "./database/renpy-rpy-file-type-migration";
import type { DatabaseWritebackMigration } from "./migration-types";

const KEY = PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY;

function read_meta(db: Database, key: string): unknown {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row === undefined ? null : JsonTool.parseStrict(String(row["value"]));
}

it("结构、数据或版本维护失败均按项原子回滚并保留前项，清除故障后可重试", () => {
  // 1. 数据迁移失败回滚本项资产与条目，保留前项，重试成功
  using db = new Database(":memory:");
  run_project_database_migrations(db, "1.0.0", []);
  db.exec(`
    CREATE TABLE records (name TEXT);
    INSERT INTO assets (path, file_type, data, original_size, compressed_size)
      VALUES ('script.rpy', 'RENPY', X'', 0, 0);
    CREATE TRIGGER reject_item BEFORE UPDATE ON items WHEN OLD.id = 2
      BEGIN SELECT RAISE(ABORT, 'item write failed'); END;
  `);
  const originals = [1, 2].map((id) => ({
    file_path: "script.rpy",
    src: `原文 ${id}`,
    dst: `译文 ${id}`,
    extra_field: { renpy: { v: 1, pair: { target_line: id } }, keep: true },
  }));
  const ins = db.prepare("INSERT INTO items VALUES (?, ?)");
  originals.forEach((item, i) => ins.run(i + 1, JSON.stringify(item)));
  const before_assets = db.prepare("SELECT * FROM assets").all();
  const before_items = db.prepare("SELECT * FROM items ORDER BY id").all();
  const list: DatabaseWritebackMigration[] = [
    { id: "first", run: (d) => d.exec("INSERT INTO records VALUES ('first')") },
    { id: "renpy-rpy-file-type", run: run_renpy_rpy_file_type_migration },
  ];

  expect(() => run_project_database_migrations(db, "1.0.0", list)).toThrow("item write failed");
  expect(db.prepare("SELECT * FROM assets").all()).toEqual(before_assets);
  expect(db.prepare("SELECT * FROM items ORDER BY id").all()).toEqual(before_items);
  expect(read_meta(db, KEY)).toEqual(["first"]);

  db.exec("DROP TRIGGER reject_item");
  run_project_database_migrations(db, "1.0.0", list);
  expect(db.prepare("SELECT file_type FROM assets").all()).toEqual([{ file_type: "RENPY_RPY" }]);
  expect(
    db
      .prepare("SELECT data FROM items ORDER BY id")
      .all()
      .map((r) => JSON.parse(String(r.data))),
  ).toEqual(
    originals.map((i) => ({ ...i, extra_field: { renpy_rpy: i.extra_field.renpy, keep: true } })),
  );
  expect(read_meta(db, KEY)).toEqual(["first", "renpy-rpy-file-type"]);

  // 2. 结构/版本维护失败一起回滚，解除后可重试升级版本与列
  using db2 = new Database(":memory:");
  run_project_database_migrations(db2, "1.0.0", []);
  db2.exec(`
    ALTER TABLE assets DROP COLUMN sort_order;
    CREATE TRIGGER reject_ver BEFORE INSERT ON meta WHEN NEW.key = 'target_app_version'
      BEGIN SELECT RAISE(ABORT, 'version write failed'); END;
  `);
  expect(() => run_project_database_migrations(db2, "2.0.0", [])).toThrow("version write failed");
  expect(read_meta(db2, "target_app_version")).toBe("1.0.0");
  expect(
    db2
      .prepare("PRAGMA table_info(assets)")
      .all()
      .some((r) => r.name === "sort_order"),
  ).toBe(false);
  db2.exec("DROP TRIGGER reject_ver");
  run_project_database_migrations(db2, "2.0.0", []);
  expect(read_meta(db2, "target_app_version")).toBe("2.0.0");
  expect(
    db2
      .prepare("PRAGMA table_info(assets)")
      .all()
      .some((r) => r.name === "sort_order"),
  ).toBe(true);
});

it.each([false, true])("真实旧工程全量与部分续跑升级均幂等并保留私有与损坏行：%s", (partial) => {
  using db = new Database(":memory:");
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE rules (id INTEGER PRIMARY KEY, type TEXT, data TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, path TEXT UNIQUE, data BLOB, original_size INTEGER, compressed_size INTEGER);
  `);
  const original = Buffer.from(
    JSON.stringify({
      project: { files: { first: { data: [["first"], ["second"]] }, next: { data: [["原文"]] } } },
    }),
  );
  const compressed = zstdCompressSync(original);
  const add_asset = db.prepare("INSERT INTO assets VALUES (?, ?, ?, ?, ?)");
  add_asset.run(1, "story.TRANS", compressed, original.length, compressed.length);
  add_asset.run(2, "old.md", compressed, original.length, compressed.length);
  add_asset.run(3, "script.rpy", compressed, original.length, compressed.length);

  const add_item = db.prepare("INSERT INTO items VALUES (?, ?)");
  add_item.run(
    1,
    JSON.stringify({
      src: "原文",
      dst: "译文",
      name_src: [123, "姓名", "附加"],
      name_dst: ["译名", "附加译名"],
      file_path: "story.TRANS",
      file_type: "TRANS",
      tag: "next",
      status: partial ? "PROCESSED" : "PROCESSED_IN_PAST",
      ...(partial
        ? { row: 2, text_type: "NONE", skip_internal_filter: true }
        : { row_number: "2" }),
      extra_field: {
        tag: ["aqua"],
        private: true,
        ...(partial ? { trans_ref: { file_key: "next", row_index: 0 } } : {}),
      },
      legacy_private: { keep: true },
    }),
  );
  add_item.run(
    2,
    JSON.stringify({
      src: "# 旧正文",
      file_path: "old.md",
      file_type: "MD",
      row: 0,
      status: "ERROR",
    }),
  );
  add_item.run(3, "broken-json");
  add_item.run(
    4,
    JSON.stringify({
      file_path: "script.rpy",
      file_type: "RENPY",
      dst: "译文",
      extra_field: { renpy: { v: 1 } },
    }),
  );

  const early_ids = [
    "project-rule-storage",
    "quality-rule-entry-identity",
    "project-item-stable-metadata",
    "trans-item-metadata",
  ];
  if (partial) db.prepare("INSERT INTO meta VALUES (?, ?)").run(KEY, JSON.stringify(early_ids));

  run_project_database_migrations(db, "1.0.0");

  const rows = db.prepare("SELECT data FROM items ORDER BY id").all();
  const first = JSON.parse(String(rows[0]!.data));
  expect(first).toMatchObject({
    src: "原文",
    dst: "译文",
    row: 2,
    status: "PROCESSED",
    skip_internal_filter: true,
    name_src: "姓名",
    name_dst: "译名",
    extra_field: { tag: ["aqua"], private: true, trans_ref: { file_key: "next", row_index: 0 } },
    legacy_private: { keep: true },
  });
  expect(first).not.toHaveProperty("row_number");
  expect(first).not.toHaveProperty("text_type");
  expect(JSON.parse(String(rows[1]!.data))).toMatchObject({ status: "NONE" });
  expect(JSON.parse(String(rows[1]!.data))).not.toHaveProperty("file_type");
  expect(rows[2]!.data).toBe("broken-json");
  expect(JSON.parse(String(rows[3]!.data))).toMatchObject({
    dst: "译文",
    extra_field: { renpy_rpy: { v: 1 } },
  });
  expect(db.prepare("SELECT file_type FROM assets WHERE path = 'old.md'").get()?.file_type).toBe(
    "MD",
  );
  expect(
    db.prepare("SELECT file_type FROM assets WHERE path = 'script.rpy'").get()?.file_type,
  ).toBe("RENPY_RPY");
  expect(read_meta(db, KEY)).toEqual([
    ...early_ids,
    "project-item-public-contract",
    "asset-file-type",
    "renpy-rpy-file-type",
    "item-name-text",
    "item-error-status",
    "item-duplicated-status",
  ]);

  // 重复执行完全幂等
  const meta_before = db.prepare("SELECT * FROM meta ORDER BY key").all();
  run_project_database_migrations(db, "1.0.0");
  expect(db.prepare("SELECT data FROM items ORDER BY id").all()).toEqual(rows);
  expect(db.prepare("SELECT * FROM meta ORDER BY key").all()).toEqual(meta_before);
});

it("新库原生 Ren’Py 资产重开保留身份，且缺失单个迁移标记时能独立补跑", () => {
  using db = new Database(":memory:");
  initialize_new_project_database(db, "1.0.0");
  db.exec(
    "INSERT INTO assets (path, file_type, data, original_size, compressed_size) VALUES ('game.renpy', 'RENPY', X'', 0, 0)",
  );
  const renpy_item = { file_path: "game.renpy", extra_field: { renpy: { key: "say:1" } } };
  db.prepare("INSERT INTO items VALUES (1, ?)").run(JSON.stringify(renpy_item));
  run_project_database_migrations(db, "1.0.0");
  expect(db.prepare("SELECT file_type FROM assets").get()?.file_type).toBe("RENPY");
  expect(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id = 1").get()?.data))).toEqual(
    renpy_item,
  );

  const applied = read_meta(db, KEY) as string[];
  db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
    JSON.stringify(applied.filter((id) => id !== "item-name-text")),
    KEY,
  );
  db.prepare("INSERT INTO items VALUES (2, ?)").run(
    JSON.stringify({ name_src: ["Alice", "extra"], name_dst: ["译名"], unknown: { keep: true } }),
  );
  run_project_database_migrations(db, "1.0.0");
  expect(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id = 2").get()!.data))).toEqual(
    {
      name_src: "Alice",
      name_dst: "译名",
      unknown: { keep: true },
    },
  );
  expect(read_meta(db, KEY)).toEqual(applied);
});
