import { describe, expect, it } from "vitest";
import { compileLiteralPatterns, normalizeLiteralText } from "./literal-matcher";

describe("共享字面量匹配器", () => {
  it("区分大小写规则均执行 NFKC、保留重叠与 UTF-16 范围，并支持 scan 与子集过滤", () => {
    expect(normalizeLiteralText("ＳＴＲＡẞＥ I ΟΣ", false)).toBe("strasse i οσ");

    const matcher = compileLiteralPatterns([
      { key: "sensitive", text: "JK", case_sensitive: true },
      { key: "aa", text: "aa", case_sensitive: true },
      { key: "emoji", text: "😀", case_sensitive: true },
      { key: "folded-a", text: "straße", case_sensitive: false },
      { key: "folded-b", text: "STRASSE", case_sensitive: false },
    ]);
    expect(matcher.match("ＪＫ ｊｋ")).toEqual([
      { key: "sensitive", ranges: [{ start: 0, end: 2 }] },
    ]);
    expect(matcher.match("aaa\r\n😀Straße")).toEqual([
      {
        key: "aa",
        ranges: [
          { start: 0, end: 2 },
          { start: 1, end: 3 },
        ],
      },
      { key: "emoji", ranges: [{ start: 5, end: 7 }] },
      { key: "folded-a", ranges: [{ start: 7, end: 13 }] },
      { key: "folded-b", ranges: [{ start: 7, end: 13 }] },
    ]);
    expect(
      matcher.match("aaa\r\n😀Straße", new Set(["emoji", "folded-b"])).map((m) => m.key),
    ).toEqual(["emoji", "folded-b"]);

    const streamed: Array<{ key: string; start: number; end: number }> = [];
    compileLiteralPatterns([
      { key: "root", text: "城", case_sensitive: true },
      { key: "full", text: "白之城", case_sensitive: true },
    ]).scan("白之城", (key, range) => streamed.push({ key, ...range }));
    expect(streamed).toEqual([
      { key: "full", start: 0, end: 3 },
      { key: "root", start: 2, end: 3 },
    ]);
  });

  it("match / scanKeys / matches 保持一致的 Unicode 折叠与字符展开合并语义", () => {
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
      const matches = matcher.match(text);
      const keys: string[] = [];
      matcher.scanKeys(text, (k) => keys.push(k));
      expect(keys.toSorted(), text).toEqual(matches.map((m) => m.key).toSorted());
      expect(matcher.matches(text), text).toBe(matches.length > 0);
    }
    expect(
      compileLiteralPatterns([
        { key: "sigma", text: "ΟΣ", case_sensitive: false },
        { key: "s", text: "s", case_sensitive: false },
      ]).match("ΟΣ ος οσ ß"),
    ).toEqual([
      {
        key: "sigma",
        ranges: [
          { start: 0, end: 2 },
          { start: 3, end: 5 },
          { start: 6, end: 8 },
        ],
      },
      { key: "s", ranges: [{ start: 9, end: 10 }] },
    ]);
  });

  it("忽略空 pattern 并拒绝重复 key", () => {
    const empty = compileLiteralPatterns([{ key: "e", text: "", case_sensitive: false }]);
    expect(empty.matches("任意")).toBe(false);
    expect(() =>
      compileLiteralPatterns([
        { key: "same", text: "a", case_sensitive: true },
        { key: "same", text: "b", case_sensitive: false },
      ]),
    ).toThrow("Duplicate literal pattern key");
  });
});
