import { describe, expect, it } from "vitest";
import {
  collect_foreign_residue_fragments,
  has_translation_similarity_issue,
  is_translation_text_similar,
} from "./translation-quality-rules";

describe("translation-quality-rules", () => {
  it("按目标语言去重收集外文残留、保留附标、忽略孤立拉丁与 2~4 位 ASCII 大写缩写", () => {
    expect(
      collect_foreign_residue_fragments({
        text: "甲かな乙カナかな，OpenAI，текст，한글，かな，か\u3099 ｶﾞ 123 👩‍💻",
        targetLanguage: "ZH",
      }),
    ).toEqual(["かな", "カナかな", "OpenAI", "текст", "한글", "か\u3099", "ｶﾞ"]);

    expect(
      collect_foreign_residue_fragments({
        text: "按 A/X 键，é，e\u0301，AB ABC ABCD ABCDE Ab ＡＢ ÉA Aあ β",
        targetLanguage: "ZH",
      }),
    ).toEqual(["ABCDE", "Ab", "ＡＢ", "ÉA", "Aあ", "β"]);

    for (const [targetLanguage, own, foreign] of [
      ["ZH", "中文", "Latin"],
      ["JA", "東京へ行く", "한글"],
      ["KO", "東京에 간다", "かな"],
      ["EN", "cafe\u0301", "Кириллица"],
      ["RU", "Русский", "Latin"],
      ["AR", "الْعَرَبِيَّةُـ", "Latin"],
      ["TH", "ภาษาไทย่", "Latin"],
    ] as const) {
      expect(collect_foreign_residue_fragments({ text: own, targetLanguage })).toEqual([]);
      expect(collect_foreign_residue_fragments({ text: foreign, targetLanguage })).toEqual([
        foreign,
      ]);
    }
  });

  it("仅中文目标要求原译相似且译文有外文残留", () => {
    expect(is_translation_text_similar("alpha", "alpha!")).toBe(true);
    expect(is_translation_text_similar("abcdefghij", "abcdefghik")).toBe(true);
    expect(is_translation_text_similar("abc", "abd")).toBe(false);
    expect(is_translation_text_similar("", "alpha")).toBe(false);

    for (const [src, dst, targetLanguage, expected] of [
      ["東京", "東京", "ZH", false],
      ["東京", "東京あ", "ZH-HANT", true],
      ["韓國HTTP", "韓國HTTP", "ZH-HANT", false],
      ["韓國", "韓國한", "ZH", true],
      ["same text", "same text", "ZH", true],
      ["same text", "same text", "DE", true],
    ] as const) {
      expect(
        has_translation_similarity_issue({
          src,
          dst,
          targetLanguage,
          has_foreign_residue:
            collect_foreign_residue_fragments({ text: dst, targetLanguage }).length > 0,
        }),
        `${targetLanguage}: ${src}->${dst}`,
      ).toBe(expected);
    }
  });
});
