import { Database } from "node:sqlite";
import { expect, it } from "vitest";
import { run_item_error_status_migration } from "./item-error-status-migration";

it("仅将历史 ERROR 转为 NONE，保留译文与格式私有字段", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const item = { dst: "旧译文", name_dst: "旧译名", extra_field: { private: true } };
  const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
  insert.run(1, JSON.stringify({ ...item, status: "ERROR" }));
  insert.run(2, JSON.stringify({ ...item, status: "PROCESSED" }));

  run_item_error_status_migration(db);
  expect(
    db
      .prepare("SELECT data FROM items ORDER BY id")
      .all()
      .map((row) => JSON.parse(String(row.data))),
  ).toEqual([
    { ...item, status: "NONE" },
    { ...item, status: "PROCESSED" },
  ]);
});
