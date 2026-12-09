import { describe, expect, it } from "vitest";
import {
  collect_quality_rule_duplicate_groups,
  preview_quality_rule_import,
  QualityRuleImportRuleTypeValue,
} from "./quality-rule-import";
import type { JsonRecord } from "../../domain/json";

describe("quality-rule-import", () => {
  it("跳过/覆盖预览按冲突类型分类，允许新空目标清空旧值并丢弃坏条目", () => {
    const preview = preview_quality_rule_import({
      rule_type: QualityRuleImportRuleTypeValue.GLOSSARY,
      existing: [
        { src: "艾琳", dst: "Erin", info: "旧", case_sensitive: false },
        { src: "空旧", dst: "", info: "", case_sensitive: false },
        { src: "被清", dst: "Old", info: "旧", case_sensitive: false },
      ],
      incoming: [
        { src: "艾琳", dst: "Eileen", info: "新", case_sensitive: false },
        { src: "空旧", dst: "New", info: "", case_sensitive: false },
        { src: "被清", dst: "", info: "", case_sensitive: false },
        { src: "贝尔", dst: "Belle", info: "角色名", case_sensitive: false },
      ],
    });

    expect(preview.duplicate_count).toBe(3);
    expect(preview.non_duplicate_count).toBe(1);
    expect(preview.duplicates.map((d) => d.kind)).toEqual([
      "different-target",
      "existing-target-empty",
      "incoming-target-empty",
    ]);
    expect(preview.skip_entries.map((e) => [e.src, e.dst])).toEqual([
      ["艾琳", "Erin"],
      ["空旧", ""],
      ["被清", "Old"],
      ["贝尔", "Belle"],
    ]);
    expect(preview.overwrite_entries.map((e) => [e.src, e.dst])).toEqual([
      ["艾琳", "Eileen"],
      ["空旧", "New"],
      ["被清", ""],
      ["贝尔", "Belle"],
    ]);

    // 丢弃空 src 与非对象条目。
    const sanitized = preview_quality_rule_import({
      rule_type: QualityRuleImportRuleTypeValue.GLOSSARY,
      existing: [{ src: "   ", dst: "X" }],
      incoming: [
        "bad",
        { src: null, dst: "Y" },
        { src: "A", dst: "甲" },
      ] as unknown as JsonRecord[],
    });
    expect(sanitized.overwrite_entries).toEqual([
      { src: "A", dst: "甲", info: "", regex: false, case_sensitive: false },
    ]);
  });

  it("按规则类型、pattern kind、大小写策略与 NFKC 执行身份判重，空导入保留已有重复", () => {
    // 同 case_sensitive 下的全半角判重。
    const nfkc = preview_quality_rule_import({
      rule_type: QualityRuleImportRuleTypeValue.GLOSSARY,
      existing: [{ src: "JK", dst: "旧", case_sensitive: true }],
      incoming: [{ src: "ＪＫ", dst: "新", case_sensitive: true }],
    });
    expect(nfkc.duplicate_count).toBe(1);
    expect(nfkc.overwrite_entries).toHaveLength(1);
    expect(nfkc.overwrite_entries[0]?.dst).toBe("新");

    // 不同 case_sensitive / regex / 正则源码各自保持独立身份。
    for (const [rule_type, existing, incoming] of [
      [
        QualityRuleImportRuleTypeValue.GLOSSARY,
        [{ src: "HP", dst: "生命值", case_sensitive: true }],
        [
          { src: "hp", dst: "hp", case_sensitive: true },
          { src: "hp", dst: "血量", case_sensitive: false },
        ],
      ],
      [
        QualityRuleImportRuleTypeValue.PRE_REPLACEMENT,
        [{ src: "foo", dst: "A", regex: true, case_sensitive: false }],
        [
          { src: "foo", dst: "B", regex: true, case_sensitive: true },
          { src: "foo", dst: "C", regex: false, case_sensitive: false },
        ],
      ],
      [
        QualityRuleImportRuleTypeValue.TEXT_PRESERVE,
        [{ src: "{name}", info: "旧" }],
        [{ src: "{NAME}", info: "新" }],
      ],
    ] as const) {
      const p = preview_quality_rule_import({
        rule_type,
        existing: [...existing],
        incoming: [...incoming],
      });
      expect(p.duplicate_count).toBe(0);
      expect(p.overwrite_entries).toHaveLength(existing.length + incoming.length);
    }

    // 空导入不改写现有重复条目。
    const empty = preview_quality_rule_import({
      rule_type: QualityRuleImportRuleTypeValue.GLOSSARY,
      existing: [
        { src: "HP", dst: "旧", case_sensitive: true },
        { src: "HP", dst: "新", case_sensitive: true },
      ],
      incoming: [],
    });
    expect(empty.overwrite_entries.map((e) => e.dst)).toEqual(["旧", "新"]);
  });

  it("collect_quality_rule_duplicate_groups 仅返回执行身份相同的重复组", () => {
    expect(
      collect_quality_rule_duplicate_groups({
        rule_type: QualityRuleImportRuleTypeValue.GLOSSARY,
        entries: [
          { src: "Alpha", dst: "A", case_sensitive: false },
          { src: "ＡＬＰＨＡ", dst: "B", case_sensitive: false },
          { src: "Beta", dst: "C", case_sensitive: false },
        ],
      }),
    ).toEqual([{ key: JSON.stringify(["literal", false, "alpha"]), indexes: [0, 1] }]);
  });
});
