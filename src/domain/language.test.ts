import { describe, expect, it } from "vitest";
import {
  ALL_LANGUAGE_CODE,
  classify_target_language_grapheme,
  has_cjk_language_character,
  has_language_body_character,
  has_language_character,
  is_cjk_language_code,
  normalize_language_code,
  normalize_source_language_code,
  normalize_target_language_code,
} from "./language";

describe("语言规则", () => {
  it("归一化语言代码与源/目标/CJK 分组边界", () => {
    expect(normalize_language_code(" zh-hant ")).toBe("ZH-HANT");
    expect(normalize_language_code("ZH_HANT")).toBeNull();
    expect(normalize_source_language_code("ZH-HANT")).toBeNull();
    expect(normalize_target_language_code("ALL")).toBeNull();
    expect([
      is_cjk_language_code("ja"),
      is_cjk_language_code("zh-hant"),
      is_cjk_language_code("EN"),
    ]).toEqual([true, true, false]);
    expect([
      has_cjk_language_character("{名前}"),
      has_cjk_language_character("{player_name}"),
    ]).toEqual([true, false]);
  });

  it("按 Unicode Script 区分正文字符与附属标记，ALL 关闭过滤", () => {
    for (const [code, accepted, rejected] of [
      ["ZH", ["你", "𰀀", "﨎"], ["abc", ""]],
      ["JA", ["あ", "カーテン"], ["ーーー"]],
      ["RU", ["Ёжик"], ["Ⰰ"]],
      ["AR", ["ع", "ࡰ"], ["\u064e", "٣"]],
      ["TH", ["ภาษาไทย"], ["\u0e48", "๕"]],
      ["FR", ["e\u0301"], ["\u0301", "×÷"]],
    ] as const) {
      for (const text of accepted)
        expect(has_language_character(text, code), `${code}:${text}`).toBe(true);
      for (const text of rejected)
        expect(has_language_character(text, code), `${code}:${text}`).toBe(false);
    }
    expect(has_language_character("", ALL_LANGUAGE_CODE)).toBe(true);
    expect([has_language_body_character("・･ー"), has_language_body_character("β")]).toEqual([
      false,
      true,
    ]);
  });

  it("按完整字素簇分类目标文字、拉丁/其他残留与中性内容", () => {
    for (const [grapheme, target, expected] of [
      ["か\u3099", "JA", "allowed"],
      ["か\u3099", "ZH", "other-residue"],
      ["َ", "AR", "allowed"],
      ["่", "ZH", "other-residue"],
      ["〮", "KO", "allowed"],
      ["A", "ZH", "latin-residue"],
      ["e\u0301", "ZH", "latin-residue"],
      ["́", "EN", "neutral"],
      ["👩‍💻", "ZH", "neutral"],
      ["β", "ZH", "other-residue"],
      ["א", "EN", "other-residue"],
    ] as const) {
      expect(classify_target_language_grapheme(grapheme, target), `${grapheme}->${target}`).toBe(
        expected,
      );
    }
  });
});
