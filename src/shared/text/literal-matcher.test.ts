import { describe, expect, it } from "vitest";
import {
  compileLiteralPatterns,
  findLiteralTextRanges,
  normalizeLiteralText,
  type LiteralMatcher,
  type TextRange,
} from "./literal-matcher";

function collect_scan_hits(
  matcher: LiteralMatcher,
  text: string,
): Array<{ key: string } & TextRange> {
  const hits: Array<{ key: string } & TextRange> = [];
  matcher.scan(text, (key, range) => hits.push({ key, ...range }));
  return hits;
}

describe("共享字面量匹配器", () => {
  it("区分大小写规则均执行 NFKC，并通过 scan 保留重叠与 UTF-16 范围", () => {
    expect(normalizeLiteralText("ＳＴＲＡẞＥ I ΟΣ", false)).toBe("strasse i οσ");
    expect(normalizeLiteralText("Straße ΟΣ", true)).toBe("Straße ΟΣ");

    const matcher = compileLiteralPatterns([
      { key: "sensitive", text: "JK", case_sensitive: true },
      { key: "aa", text: "aa", case_sensitive: true },
      { key: "emoji", text: "😀", case_sensitive: true },
      { key: "folded-a", text: "straße", case_sensitive: false },
      { key: "folded-b", text: "STRASSE", case_sensitive: false },
    ]);
    expect(collect_scan_hits(matcher, "ＪＫ ｊｋ")).toEqual([
      { key: "sensitive", start: 0, end: 2 },
    ]);
    expect(collect_scan_hits(matcher, "aaa\r\n😀Straße")).toEqual([
      { key: "aa", start: 0, end: 2 },
      { key: "aa", start: 1, end: 3 },
      { key: "emoji", start: 5, end: 7 },
      { key: "folded-a", start: 7, end: 13 },
      { key: "folded-b", start: 7, end: 13 },
    ]);
    expect(collect_scan_hits(matcher, "")).toEqual([]);
    expect(collect_scan_hits(matcher, "无关文本")).toEqual([]);

    const nested = compileLiteralPatterns([
      { key: "root", text: "城", case_sensitive: true },
      { key: "full", text: "白之城", case_sensitive: true },
    ]);
    expect(collect_scan_hits(nested, "白之城")).toEqual([
      { key: "full", start: 0, end: 3 },
      { key: "root", start: 2, end: 3 },
    ]);
  });

  it("scan / scanKeys / matches 保持一致的 Unicode 折叠与字符展开合并语义", () => {
    const matcher = compileLiteralPatterns([
      { key: "folded", text: "STRASSE", case_sensitive: false },
      { key: "sigma", text: "ΟΣ", case_sensitive: false },
      { key: "s", text: "s", case_sensitive: false },
      { key: "accent", text: "é", case_sensitive: false },
      { key: "hangul", text: "가", case_sensitive: false },
      { key: "kana", text: "カタカナ", case_sensitive: false },
      { key: "voiced", text: "ガ", case_sensitive: false },
      { key: "ligature", text: "fi", case_sensitive: false },
      { key: "emoji", text: "👩‍💻", case_sensitive: true },
    ]);
    for (const text of [
      "无关",
      "Straße",
      "ος οσ ß",
      "e\u0301",
      "가 ㄱㅏ ﾡￂ",
      "ｶﾀｶﾅ ｶﾞ カ\u3099",
      "ﬁ",
      "👩‍💻",
    ]) {
      const scan_keys = [...new Set(collect_scan_hits(matcher, text).map((hit) => hit.key))];
      const keys: string[] = [];
      matcher.scanKeys(text, (k) => keys.push(k));
      expect(keys.toSorted(), text).toEqual(scan_keys.toSorted());
      expect(matcher.matches(text), text).toBe(scan_keys.length > 0);
    }

    const sigma_and_s = compileLiteralPatterns([
      { key: "sigma", text: "ΟΣ", case_sensitive: false },
      { key: "s", text: "s", case_sensitive: false },
    ]);
    expect(collect_scan_hits(sigma_and_s, "ΟΣ ος οσ ß")).toEqual([
      { key: "sigma", start: 0, end: 2 },
      { key: "sigma", start: 3, end: 5 },
      { key: "sigma", start: 6, end: 8 },
      { key: "s", start: 9, end: 10 },
    ]);
  });

  it("findLiteralTextRanges 按原文顺序选取互不重叠范围，并处理字素展开与跨字素组合", () => {
    const find = (
      text: string,
      normalized_pattern: string,
      case_sensitive = false,
      global = true,
    ) => findLiteralTextRanges({ text, normalized_pattern, case_sensitive, global });

    expect(find("aaa", "aa", true)).toEqual([{ start: 0, end: 2 }]);
    expect(find("ßs", "s")).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
    ]);
    expect(find("sßss", "ss")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(find("ﬁﬁ", "f", false, false)).toEqual([{ start: 0, end: 1 }]);
    expect(find("ㄱㅏ ｶﾞ", "가")).toEqual([{ start: 0, end: 2 }]);
    expect(find("无关文本", "abc")).toEqual([]);
  });

  it("忽略空 pattern 并拒绝重复 key", () => {
    const empty = compileLiteralPatterns([{ key: "e", text: "", case_sensitive: false }]);
    expect(empty.matches("任意")).toBe(false);
    expect(collect_scan_hits(empty, "任意")).toEqual([]);
    expect(() =>
      compileLiteralPatterns([
        { key: "same", text: "a", case_sensitive: true },
        { key: "same", text: "b", case_sensitive: false },
      ]),
    ).toThrow("Duplicate literal pattern key");
  });
});
