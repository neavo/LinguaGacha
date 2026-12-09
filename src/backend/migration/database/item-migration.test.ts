import { Database } from "node:sqlite";
import { expect, it } from "vitest";
import { normalize_migration_file_type, write_item_migration } from "./item-migration";

it("已发布历史类型保持原值，未发布类型与非法值归一为 NONE", () => {
  const published = [
    "NONE",
    "MD",
    "MD_V2",
    "TXT",
    "SRT",
    "ASS",
    "VTT",
    "LRC",
    "EPUB",
    "XLSX",
    "WOLFXLSX",
    "RENPY",
    "TRANS",
    "KVJSON",
    "MESSAGEJSON",
  ];
  expect(published.map(normalize_migration_file_type)).toEqual(published);
  for (const bad of [
    "RPGMAKER_MV_MZ",
    "RPGMAKER_RGSS",
    "PDF",
    "unknown",
    "txt",
    null,
    undefined,
    1,
  ]) {
    expect(normalize_migration_file_type(bad)).toBe("NONE");
  }
});

it("跳过损坏或非对象行、仅写回变更行，转换或序列化失败传播原始错误", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const originals = ["broken-json", "[]", "null", '{"src":"keep"}', '{"src":"old","private":true}'];
  const ins = db.prepare("INSERT INTO items VALUES (?, ?)");
  originals.forEach((d, i) => ins.run(i + 1, d));
  const before = db.prepare("SELECT total_changes() AS c").get()!["c"] as number;

  write_item_migration(db, (item) => ({
    data: { ...item, src: item["src"] === "old" ? "new" : item["src"] },
    changed: item["src"] === "old",
  }));
  expect(
    db
      .prepare("SELECT data FROM items ORDER BY id")
      .all()
      .map((r) => r["data"]),
  ).toEqual([...originals.slice(0, -1), '{"src":"new","private":true}']);
  expect(db.prepare("SELECT total_changes() AS c").get()!["c"]).toBe(before + 1);

  const err = new Error("item migration failed");
  expect(() =>
    write_item_migration(db, () => {
      throw err;
    }),
  ).toThrow(err);
  expect(() =>
    write_item_migration(db, () => ({
      data: {
        toJSON() {
          throw err;
        },
      },
      changed: true,
    })),
  ).toThrow(err);
});
