import { describe, expect, it, vi } from "vitest";
import { QualityRule } from "../../domain/quality";
import * as identifier from "../utils/identifier";
import {
  create_quality_rule_entries,
  create_quality_rule_entry_id,
  normalize_quality_rule_entries,
} from "./quality-rule-entry";

describe("quality-rule-entry", () => {
  it("裁剪槽位字段、校验正则编译并拒绝空或重复 entry_id", () => {
    expect(
      normalize_quality_rule_entries(QualityRule.from_json("pre_replacement"), [
        {
          entry_id: " rule-1 ",
          src: " HP ",
          dst: " 生命值 ",
          regex: false,
          case_sensitive: true,
          info: "丢弃",
        },
      ]),
    ).toEqual([
      { entry_id: "rule-1", src: "HP", dst: "生命值", regex: false, case_sensitive: true },
    ]);

    expect(() =>
      normalize_quality_rule_entries(QualityRule.from_json("post_replacement"), [
        { entry_id: "bad", src: "(", dst: "x", regex: true, case_sensitive: false },
      ]),
    ).toThrow("Quality rule regex is invalid.");
    expect(() =>
      normalize_quality_rule_entries(QualityRule.from_json("text_preserve"), [
        { entry_id: "bad", src: "(", info: "" },
      ]),
    ).toThrow("Quality rule regex is invalid.");
    expect(() =>
      normalize_quality_rule_entries(QualityRule.from_json("pre_replacement"), [
        { entry_id: "same", src: "HP", dst: "生命值" },
        { entry_id: " same ", src: "MP", dst: "魔力值" },
      ]),
    ).toThrow("Duplicate quality rule entry_id");
    expect(() =>
      normalize_quality_rule_entries(QualityRule.from_json("glossary"), [
        { entry_id: " ", src: "苹果", dst: "Apple" },
      ]),
    ).toThrow("Quality rule entry_id must not be empty.");
  });

  it("忽略外部身份并生成不碰撞的短 ID", () => {
    const entries = create_quality_rule_entries(QualityRule.from_json("glossary"), [
      { entry_id: "external", src: "苹果", dst: "Apple", case_sensitive: false },
    ]);
    expect(entries[0]?.entry_id).toBeTruthy();
    expect(entries[0]?.entry_id).not.toBe("external");

    const spy = vi
      .spyOn(identifier, "random_id")
      .mockReturnValueOnce("collision")
      .mockReturnValue("fresh");
    try {
      const used = new Set(["collision"]);
      expect(create_quality_rule_entry_id(used)).toBe("fresh");
      expect(used).toEqual(new Set(["collision", "fresh"]));
    } finally {
      spy.mockRestore();
    }
  });
});
