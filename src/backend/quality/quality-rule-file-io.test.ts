import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSheet } from "read-excel-file/node";
import writeExcelFile from "write-excel-file/node";
import { describe, expect, it, vi } from "vitest";

import {
  export_quality_rule_entries_to_files,
  load_quality_rule_entries_from_file,
} from "./quality-rule-file-io";

vi.mock("write-excel-file/node", { spy: true });

describe("quality-rule-file-io", () => {
  it("修复非标 JSON 并保留外部字段给领域边界统一校验", async () => {
    using root = create_temp_root();
    const file_path = path.join(root.path, "rules.json");
    fs.writeFileSync(
      file_path,
      '[{"entry_id":"rule-1","src":" Alice ","dst":" 爱丽丝 ","info":" 人名 ","regex":true},{"src":"",},]',
    );

    await expect(load_quality_rule_entries_from_file(file_path)).resolves.toEqual([
      {
        src: " Alice ",
        dst: " 爱丽丝 ",
        info: " 人名 ",
        regex: true,
      },
      { src: "" },
    ]);
  });

  it("兼容 KV 字典", async () => {
    using root = create_temp_root();
    const kv_path = path.join(root.path, "kv.json");
    fs.writeFileSync(kv_path, JSON.stringify({ A: "甲", B: null }));

    await expect(load_quality_rule_entries_from_file(kv_path)).resolves.toEqual([
      { src: "A", dst: "甲", info: "", regex: false, case_sensitive: false },
      { src: "B", dst: "", info: "", regex: false, case_sensitive: false },
    ]);
  });

  it("从 Excel 第一张表导入前五列，跳过表头和空原文", async () => {
    using root = create_temp_root();
    const file_path = path.join(root.path, "rules.xlsx");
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
    ]).toFile(file_path);

    await expect(load_quality_rule_entries_from_file(file_path)).resolves.toEqual([
      {
        src: "HP",
        dst: "生命值",
        info: "2",
        regex: true,
        case_sensitive: true,
      },
      { src: "MP", dst: "魔力", info: "", regex: false, case_sensitive: false },
    ]);
  });

  it("生成 Excel 失败时保留已有 JSON", async () => {
    using root = create_temp_root();
    const base_path = path.join(root.path, "rules");
    fs.writeFileSync(`${base_path}.json`, "[]");
    vi.mocked(writeExcelFile).mockImplementationOnce(() => {
      throw new Error("Excel 编码失败");
    });

    await expect(export_quality_rule_entries_to_files(base_path, [{ src: "HP" }])).rejects.toThrow(
      "Excel 编码失败",
    );
    expect(fs.readFileSync(`${base_path}.json`, "utf8")).toBe("[]");
  });

  it("同步导出两种格式并保持公式样文本原值", async () => {
    using root = create_temp_root();
    const base_path = path.join(root.path, "glossary");
    const entries = [
      {
        entry_id: "rule-1",
        src: "=SUM(A1:A2)",
        dst: "爱丽丝",
        info: "人名",
        regex: false,
        case_sensitive: false,
      },
    ];

    await export_quality_rule_entries_to_files(base_path, entries);

    expect(JSON.parse(fs.readFileSync(`${base_path}.json`, "utf-8"))).toEqual([
      {
        src: "=SUM(A1:A2)",
        dst: "爱丽丝",
        info: "人名",
        regex: false,
        case_sensitive: false,
      },
    ]);
    expect(await readSheet(`${base_path}.xlsx`)).toEqual([
      ["src", "dst", "info", "regex", "case_sensitive"],
      ["=SUM(A1:A2)", "爱丽丝", "人名", false, false],
    ]);
  });
});

/** 为规则文件提供用例结束时自动清理的独立目录。 */
function create_temp_root(): ReturnType<typeof fs.mkdtempDisposableSync> {
  return fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-quality-rule-io-"));
}
