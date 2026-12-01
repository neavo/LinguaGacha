import { Database } from "node:sqlite";
import { expect, it } from "vitest";
import { run_project_database_migrations } from "../database-migrations";
import { run_item_duplicated_status_migration } from "./item-duplicated-status-migration";

it.each(["译文", ""])(
  "完整升级按文件、原文和原名取最小主键的已完成译文，保留未匹配条目的历史字段（%j）",
  (dst) => {
    using db = new Database(":memory:");
    run_project_database_migrations(db, "1.0.0", []);
    const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
    const duplicate = {
      file_path: "a",
      src: "同文",
      name_src: "",
      status: "DUPLICATED",
      dst: "旧译文",
      name_dst: "旧译名",
      private: 7,
    };
    const representative = {
      ...duplicate,
      name_src: null,
      status: "PROCESSED",
      dst,
      name_dst: "甲",
    };
    const inputs = [
      duplicate,
      representative,
      { ...representative, dst: "另一译文", name_dst: "乙" },
      { ...duplicate, file_path: "b" },
      { ...duplicate, name_src: "角色" },
      { ...duplicate, src: "别的原文" },
      { ...duplicate, status: "EXCLUDED", src: "别的原文" },
    ];
    inputs.forEach((data, index) => insert.run(index + 1, JSON.stringify(data)));
    insert.run(8, "broken-json");
    insert.run(9, "42");

    run_project_database_migrations(db, "1.0.0");
    const rows = db.prepare("SELECT data FROM items ORDER BY id").all();
    expect(rows.slice(0, 7).map((row) => JSON.parse(String(row.data)))).toMatchObject([
      { ...duplicate, status: "PROCESSED", dst, name_dst: "甲" },
      representative,
      inputs[2],
      ...inputs.slice(3, 6).map((item) => ({ ...item, status: "NONE" })),
      inputs[6],
    ]);
    expect(rows.slice(7).map((row) => row.data)).toEqual(["broken-json", "42"]);
    db.exec(
      "CREATE TRIGGER reject_update BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'unexpected write'); END",
    );
    run_item_duplicated_status_migration(db);
  },
);
