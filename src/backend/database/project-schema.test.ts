import { Database } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { ensure_current_project_schema, PROJECT_BUSINESS_TABLES } from "./project-schema";

describe("project-schema", () => {
  it("当前建表集合与业务表白名单双向一致，且重复执行幂等并保留数据", () => {
    using db = new Database(":memory:");
    ensure_current_project_schema(db);

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    // 双向严格相等，防止新增业务表漏记白名单导致重置对话时被误删。
    expect(new Set(tables)).toEqual(PROJECT_BUSINESS_TABLES);

    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("probe", '"keep"');
    ensure_current_project_schema(db);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'probe'").get()).toEqual({
      value: '"keep"',
    });
  });
});
