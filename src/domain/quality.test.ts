import { describe, expect, it } from "vitest";
import { Check } from "typebox/value";
import { QUALITY_RULE_BUSINESS_SCHEMAS, QUALITY_RULE_KINDS, QualityRule } from "./quality";

describe("QualityRule", () => {
  it("所有槽位统一裁剪 src、校验业务 Schema、整批拒绝坏条目并隔离未知槽位", () => {
    expect(() => QualityRule.from_json("legacy")).toThrowError(
      expect.objectContaining({ code: "quality.unknown_rule_type" }),
    );
    for (const kind of QUALITY_RULE_KINDS) {
      const rule = QualityRule.from_json(kind);
      const valid = rule.normalize_entry({ src: " \t合法\u3000 ", entry_id: " " });
      expect(valid.src).toBe("合法");
      expect(valid).not.toHaveProperty("entry_id");
      expect(Check(QUALITY_RULE_BUSINESS_SCHEMAS[kind], valid)).toBe(true);
      for (const bad_src of ["", " \t\n\u3000", 12, null]) {
        expect(Check(QUALITY_RULE_BUSINESS_SCHEMAS[kind], { ...valid, src: bad_src })).toBe(false);
        expect(() => rule.normalize_entries([valid, { ...valid, src: bad_src }])).toThrow(
          TypeError,
        );
      }
    }
  });

  it("按槽位只输出自身 canonical 字段，且仅 text_preserve 启用保护模式", () => {
    expect(
      QualityRule.from_json("pre_replacement").normalize_entries([
        {
          entry_id: " r1 ",
          src: " HP ",
          dst: " 生命值 ",
          info: "丢弃",
          regex: true,
          case_sensitive: false,
        },
      ]),
    ).toEqual([{ entry_id: "r1", src: "HP", dst: "生命值", regex: true, case_sensitive: false }]);
    expect(
      QualityRule.from_json("text_preserve").normalize_entry({ src: " <A> ", info: " 码 " }),
    ).toEqual({
      src: "<A>",
      info: "码",
    });
    expect(QualityRule.from_json("text_preserve").normalize_mode("CUSTOM")).toBe("custom");
    expect(QualityRule.from_json("glossary").normalize_mode("custom")).toBe("off");
  });
});
