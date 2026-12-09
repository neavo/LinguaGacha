import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readSheet } from "read-excel-file/node";
import { describe, expect, it, vi } from "vitest";
import writeExcelFile from "write-excel-file/node";

import {
  export_quality_rule_entries_to_files,
  load_quality_rule_entries_from_file,
} from "./quality-rule-file-io";

vi.mock("write-excel-file/node", { spy: true });

describe("quality-rule-file-io", () => {
  it("从非标 JSON、KV 字典与 Excel 第一张表前五列加载规则条目", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-quality-rule-io-"));

    const json_path = path.join(root.path, "rules.json");
    fs.writeFileSync(
      json_path,
      '[{"entry_id":"rule-1","src":" Alice ","dst":" 爱丽丝 ","info":" 人名 ","regex":true},{"src":"",},]',
    );
    await expect(load_quality_rule_entries_from_file(json_path)).resolves.toEqual([
      { src: " Alice ", dst: " 爱丽丝 ", info: " 人名 ", regex: true },
      { src: "" },
    ]);

    const kv_path = path.join(root.path, "kv.json");
    fs.writeFileSync(kv_path, JSON.stringify({ A: "甲", B: null }));
    await expect(load_quality_rule_entries_from_file(kv_path)).resolves.toEqual([
      { src: "A", dst: "甲", info: "", regex: false, case_sensitive: false },
      { src: "B", dst: "", info: "", regex: false, case_sensitive: false },
    ]);

    const xlsx_path = path.join(root.path, "rules.xlsx");
    await writeExcelFile([
      {
        sheet: "rules",
        data: [
          ["src", "dst", "info", "regex", "case_sensitive", "ignored"],
          ["HP", "生命值", 2, true, "TRUE", "ignored"],
          ["", "应跳过"],
          ["MP", "魔力"],
        ],
      },
      { sheet: "ignored", data: [["AP", "行动点"]] },
    ]).toFile(xlsx_path);
    await expect(load_quality_rule_entries_from_file(xlsx_path)).resolves.toEqual([
      { src: "HP", dst: "生命值", info: "2", regex: true, case_sensitive: true },
      { src: "MP", dst: "魔力", info: "", regex: false, case_sensitive: false },
    ]);
  });

  it("双格式导出保持公式文本原值，Excel 写入失败保留既有 JSON", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-quality-rule-io-"));
    const base_path = path.join(root.path, "glossary");

    await export_quality_rule_entries_to_files(base_path, [
      {
        entry_id: "rule-1",
        src: "=SUM(A1:A2)",
        dst: "爱丽丝",
        info: "人名",
        regex: false,
        case_sensitive: false,
      },
    ]);
    expect(JSON.parse(fs.readFileSync(`${base_path}.json`, "utf-8"))).toEqual([
      { src: "=SUM(A1:A2)", dst: "爱丽丝", info: "人名", regex: false, case_sensitive: false },
    ]);
    expect(await readSheet(`${base_path}.xlsx`)).toEqual([
      ["src", "dst", "info", "regex", "case_sensitive"],
      ["=SUM(A1:A2)", "爱丽丝", "人名", false, false],
    ]);

    const keep_base = path.join(root.path, "keep");
    fs.writeFileSync(`${keep_base}.json`, "[]");
    vi.mocked(writeExcelFile).mockImplementationOnce(() => {
      throw new Error("Excel 编码失败");
    });
    await expect(export_quality_rule_entries_to_files(keep_base, [{ src: "HP" }])).rejects.toThrow(
      "Excel 编码失败",
    );
    expect(fs.readFileSync(`${keep_base}.json`, "utf8")).toBe("[]");
  });
});
