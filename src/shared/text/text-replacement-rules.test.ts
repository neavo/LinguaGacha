import { describe, expect, it } from "vitest";
import type { TextReplacementEntry } from "../../domain/quality";
import { apply_text_replacements, compile_text_replacements } from "./text-replacement-rules";

const apply = (text: string, entries: TextReplacementEntry[]) =>
  apply_text_replacements(text, compile_text_replacements(entries));

describe("text-replacement-rules", () => {
  it("字面量按顺序执行、转义正则元字符并复用 NFKC/大小写折叠，空 src 编译报错", () => {
    expect(
      apply("Straße A.B aXb ＪＫ ｊｋ aaa", [
        { src: "STRASSE", dst: "road", regex: false, case_sensitive: false },
        { src: "a.b", dst: "\\c", regex: false, case_sensitive: false },
        { src: "JK", dst: "X", regex: false, case_sensitive: true },
        { src: "aa", dst: "y", regex: false, case_sensitive: true },
        { src: "road", dst: "", regex: false, case_sensitive: true },
      ]),
    ).toBe(" \\c aXb X ｊｋ ya");

    expect(() =>
      compile_text_replacements([{ src: "", dst: "x", regex: false, case_sensitive: true }]),
    ).toThrow("Replacement rule src must not be empty.");
  });

  it("正则按原生语义匹配、支持大小写开关与反斜杠捕获并保留美元字面量", () => {
    expect(apply("ABbb aB", [{ src: "ab+", dst: "x", regex: true, case_sensitive: false }])).toBe(
      "x x",
    );
    expect(apply("aa AA ＪＫ", [{ src: "A+", dst: "x", regex: true, case_sensitive: true }])).toBe(
      "aa x ＪＫ",
    );
    expect(
      apply("Name: Alice", [
        { src: "Name: (.+)", dst: "\\1 / $1", regex: true, case_sensitive: true },
      ]),
    ).toBe("Alice / $1");
  });

  it("字面量与正则交错改写时及时失效规范化缓存，并保留空串正则语义", () => {
    expect(
      apply("foo", [
        { src: "miss", dst: "ignored", regex: false, case_sensitive: false },
        { src: "FOO", dst: "Straße", regex: false, case_sensitive: false },
        { src: "strasse", dst: "", regex: false, case_sensitive: false },
        { src: "nope", dst: "x", regex: false, case_sensitive: true },
        { src: "^$", dst: "ＨＰ", regex: true, case_sensitive: true },
        { src: "hp", dst: "体力", regex: false, case_sensitive: false },
      ]),
    ).toBe("体力");
  });
});
