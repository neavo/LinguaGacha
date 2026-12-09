import { Database } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { JsonTool } from "../../../shared/utils/json-tool";
import { run_quality_rule_entry_identity_migration } from "./quality-rule-entry-identity-migration";

afterEach(() => vi.restoreAllMocks());

function setup_db(db: Database) {
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, data TEXT NOT NULL);
  `);
}
const write_meta = (db: Database, key: string, v: unknown) =>
  db.prepare("INSERT INTO meta VALUES (?, ?)").run(key, JsonTool.stringifyStrict(v));
const read_meta = (db: Database, key: string) => {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row === undefined ? null : JsonTool.parseStrict(String(row["value"]));
};
const write_rules = (db: Database, type: string, entries: unknown[]) =>
  db
    .prepare("INSERT INTO rules (type, data) VALUES (?, ?)")
    .run(type, JsonTool.stringifyStrict(entries));
const read_rules = (db: Database, type: string) =>
  JsonTool.parseStrict<Array<Record<string, unknown>>>(
    String(db.prepare("SELECT data FROM rules WHERE type = ?").get(type)!["data"]),
  );

describe("run_quality_rule_entry_identity_migration", () => {
  it("预留并避碰已有身份、按历史小数基线或聚合基线推进修订，且重放完全幂等", () => {
    using frac = new Database(":memory:");
    setup_db(frac);
    write_meta(frac, "quality_rule_revision.glossary", "1.8");
    write_rules(frac, "glossary", [{ src: "用語", dst: "term" }]);
    run_quality_rule_entry_identity_migration(frac);
    expect(read_meta(frac, "quality_rule_revision.glossary")).toBe(2);

    using db = new Database(":memory:");
    setup_db(db);
    write_meta(db, "quality_rule_revision.glossary", 4);
    write_meta(db, "quality_rule_revision.text_preserve", 7);
    write_meta(db, "quality_rule_revision.pre_replacement", 2);
    write_meta(db, "quality_rule_revision.post_replacement", 1);
    write_rules(db, "glossary", [
      { src: "缺失", dst: "D" },
      { entry_id: "ABCDE", src: "保留", dst: "A" },
      { entry_id: " ABCDE ", src: "重复", dst: "B" },
      { entry_id: "000000", src: "后续身份", dst: "C" },
    ]);
    write_rules(db, "text_preserve", [
      { entry_id: "ABCDE", src: "跨 kind 保持" },
      { entry_id: "legacy-entry", src: "已有身份" },
    ]);
    write_rules(db, "pre_translation_replacement", [{ entry_id: " VWXYZ ", src: "前", dst: "后" }]);

    let byte = 0;
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((v: Uint8Array) =>
      v.fill(byte++)) as typeof crypto.getRandomValues);
    run_quality_rule_entry_identity_migration(db);

    const glossary = read_rules(db, "glossary");
    const ids = glossary.map((e) => e["entry_id"]);
    expect(ids[1]).toBe("ABCDE");
    expect(ids[3]).toBe("000000");
    expect(new Set(ids)).toHaveLength(glossary.length);
    expect(read_rules(db, "text_preserve")).toEqual([
      { entry_id: "ABCDE", src: "跨 kind 保持" },
      { entry_id: "legacy-entry", src: "已有身份" },
    ]);
    expect(read_rules(db, "pre_translation_replacement")[0]?.["entry_id"]).toBe("VWXYZ");
    expect(read_meta(db, "quality_rule_revision.glossary")).toBe(8);
    expect(read_meta(db, "quality_rule_revision.pre_replacement")).toBe(8);
    expect(read_meta(db, "quality_rule_revision.text_preserve")).toBe(7);

    const snapshot = db.prepare("SELECT type, data FROM rules ORDER BY id").all();
    run_quality_rule_entry_identity_migration(db);
    expect(db.prepare("SELECT type, data FROM rules ORDER BY id").all()).toEqual(snapshot);
    expect(read_meta(db, "quality_rule_revision.glossary")).toBe(8);
  });
});
