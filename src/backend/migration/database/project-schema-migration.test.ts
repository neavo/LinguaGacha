import { Database } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { run_project_schema_migration } from "./project-schema-migration";

describe("run_project_schema_migration", () => {
  it("补建知识表与 assets 稳定排序/默认类型、不建旧 PDF 表，且重复执行保留数据", () => {
    using db = new Database(":memory:");
    db.exec(`
      CREATE TABLE assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        data BLOB NOT NULL,
        original_size INTEGER NOT NULL,
        compressed_size INTEGER NOT NULL
      );
    `);
    const ins = db.prepare(
      "INSERT INTO assets (path, data, original_size, compressed_size) VALUES (?, ?, ?, ?)",
    );
    ins.run("b.txt", Buffer.from("b"), 1, 1);
    ins.run("a.txt", Buffer.from("a"), 1, 1);

    run_project_schema_migration(db);
    expect(db.prepare("SELECT path, sort_order, file_type FROM assets ORDER BY id").all()).toEqual([
      { path: "b.txt", sort_order: 0, file_type: "NONE" },
      { path: "a.txt", sort_order: 1, file_type: "NONE" },
    ]);
    expect(() => db.exec("UPDATE assets SET file_type = NULL")).toThrow(
      "NOT NULL constraint failed",
    );
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE name IN ('pdf_documents', 'pdf_pages')")
        .all(),
    ).toEqual([]);

    db.prepare("INSERT INTO knowledge VALUES (?, ?)").run("note.md", "old note");
    run_project_schema_migration(db);
    expect(db.prepare("SELECT path, text FROM knowledge").all()).toEqual([
      { path: "note.md", text: "old note" },
    ]);
  });
});
