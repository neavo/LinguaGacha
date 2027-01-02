import { describe, expect, it } from "vitest";
import {
  compile_text_pattern,
  create_text_keyword_matcher,
  create_text_keywords_matcher,
  matches_text_pattern,
  replace_text_pattern,
} from "./text-pattern";

describe("text-pattern", () => {
  it("替换支持 JS/反斜杠捕获与字面量模式，复用 Unicode 折叠并拒绝字面量用正则语法", () => {
    const js_regex = compile_text_pattern({
      source_text: "Name: (.+)",
      mode: "regex",
      global: true,
    })!;
    expect(
      replace_text_pattern({
        text: "Name: Alice\nName: Bob",
        pattern: js_regex,
        replacement_text: "$1",
        replacement_syntax: "javascript",
      }),
    ).toEqual({ text: "Alice\nBob", count: 2 });

    const bs_regex = compile_text_pattern({
      source_text: "(.+?)=(.+)",
      mode: "regex",
      global: true,
    })!;
    expect(
      replace_text_pattern({
        text: "name=Alice",
        pattern: bs_regex,
        replacement_text: "\\2 / $1",
        replacement_syntax: "backslash",
      }),
    ).toEqual({ text: "Alice / $1", count: 1 });

    const lit = compile_text_pattern({ source_text: "Name", mode: "literal", global: true })!;
    expect(
      replace_text_pattern({
        text: "Name: Alice",
        pattern: lit,
        replacement_text: "$&",
        replacement_syntax: "literal",
      }),
    ).toEqual({ text: "$&: Alice", count: 1 });
    expect(() =>
      replace_text_pattern({
        text: "Name",
        pattern: lit,
        replacement_text: "$&",
        replacement_syntax: "javascript",
      }),
    ).toThrow("Literal mode only supports literal replacement syntax.");

    const folded = compile_text_pattern({
      source_text: "STRASSE",
      mode: "literal",
      case_sensitive: false,
      global: true,
    })!;
    expect(matches_text_pattern("Straße", folded)).toBe(true);
    expect(matches_text_pattern("无关", folded)).toBe(false);
    expect(
      replace_text_pattern({
        text: "Straße",
        pattern: folded,
        replacement_text: "路",
        replacement_syntax: "literal",
      }),
    ).toEqual({
      text: "路",
      count: 1,
    });
    expect(
      replace_text_pattern({
        text: "无关",
        pattern: folded,
        replacement_text: "路",
        replacement_syntax: "literal",
      }),
    ).toEqual({
      text: "无关",
      count: 0,
    });

    const overlap = compile_text_pattern({
      source_text: "aa",
      mode: "literal",
      case_sensitive: true,
      global: true,
    })!;
    expect(
      replace_text_pattern({
        text: "aaa",
        pattern: overlap,
        replacement_text: "x",
        replacement_syntax: "literal",
      }),
    ).toEqual({
      text: "xa",
      count: 1,
    });

    const single = compile_text_pattern({
      source_text: "aa",
      mode: "literal",
      case_sensitive: true,
      global: false,
    })!;
    expect(
      replace_text_pattern({
        text: "aa aa",
        pattern: single,
        replacement_text: "x",
        replacement_syntax: "literal",
      }),
    ).toEqual({
      text: "x aa",
      count: 1,
    });
  });

  it("单/多关键词保持相同 Unicode 命中并按匹配语义去重", () => {
    for (const [kw, text] of [
      ["STRASSE", "Straße"],
      ["HP", "ＨＰ"],
      ["가", "가"],
      ["😀", "前😀后"],
      ["\uD83D", "😀"],
    ] as const) {
      for (const keywords of [[kw], [kw, "__absent__"]]) {
        const m = create_text_keywords_matcher({ keywords, is_regex: false });
        expect(m.matches(text)).toBe(true);
        expect(m.match(text)).toEqual([kw]);
      }
    }

    const dedup = create_text_keywords_matcher({
      keywords: ["Alice", " alice ", "ＡＬＩＣＥ", "白之城", "白之城", "骑士"],
      is_regex: false,
    });
    expect(dedup.keywords).toEqual(["Alice", "白之城", "骑士"]);
    expect(dedup.match("alice 是白之城骑士")).toEqual(["Alice", "白之城", "骑士"]);
    expect(dedup.matches("无关文本")).toBe(false);
  });

  it("正则关键词去重、保留模式首尾空格、空筛选全匹配且非法正则返回错误信息", () => {
    const dup = create_text_keywords_matcher({ keywords: ["^alpha$", "^alpha$"], is_regex: true });
    expect(dup.keywords).toEqual(["^alpha$"]);
    expect(dup.match("ALPHA")).toEqual(["^alpha$"]);

    const leading_space = create_text_keyword_matcher({ keyword: "^ ", is_regex: true });
    expect(leading_space.matches(" heading")).toBe(true);
    expect(leading_space.matches("heading")).toBe(false);

    expect(create_text_keyword_matcher({ keyword: "   ", is_regex: true }).matches("任意")).toBe(
      true,
    );

    const broken = create_text_keyword_matcher({ keyword: "(", is_regex: true });
    expect(broken.invalid_regex_message).not.toBeNull();
    expect(broken.matches("anything")).toBe(false);
  });
});
