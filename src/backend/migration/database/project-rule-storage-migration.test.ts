import { Database } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { JsonTool } from "../../../shared/utils/json-tool";
import { run_project_rule_storage_migration } from "./project-rule-storage-migration";

describe("run_project_rule_storage_migration", () => {
  it("归并旧规则槽位载荷为当前单行形状，并原样保留停用的语言提示词槽位", () => {
    using db = new Database(":memory:");
    db.exec(
      "CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, data TEXT NOT NULL)",
    );
    const ins = db.prepare("INSERT INTO rules (type, data) VALUES (?, ?)");
    ins.run("GLOSSARY", JsonTool.stringifyStrict({ src: "甲", dst: "A" }));
    ins.run("glossary", JsonTool.stringifyStrict([{ src: "乙", dst: "B" }, "散落值"]));
    ins.run("TRANSLATION_PROMPT", JsonTool.stringifyStrict("旧提示词"));
    ins.run("CUSTOM_PROMPT_ZH", '"旧中文提示词"');
    ins.run("CUSTOM_PROMPT_ZH", '{ "text": "另一条旧中文提示词" }');
    ins.run("CUSTOM_PROMPT_EN", "broken-json");

    run_project_rule_storage_migration(db);

    const rows = db.prepare("SELECT type, data FROM rules ORDER BY id").all();
    expect(
      rows
        .slice(0, 2)
        .map((r) => ({ type: r["type"], data: JsonTool.parseStrict(String(r["data"])) })),
    ).toEqual([
      { type: "glossary", data: [{ src: "乙", dst: "B" }, { value: "散落值" }] },
      { type: "translation_prompt", data: { text: "旧提示词" } },
    ]);
    expect(rows.slice(2)).toEqual([
      { type: "CUSTOM_PROMPT_ZH", data: '"旧中文提示词"' },
      { type: "CUSTOM_PROMPT_ZH", data: '{ "text": "另一条旧中文提示词" }' },
      { type: "CUSTOM_PROMPT_EN", data: "broken-json" },
    ]);
  });
});
