import { describe, expect, it } from "vitest";
import {
  build_text_preserve_rule,
  type TextPreserveRule,
} from "../../../../shared/text/text-preserve-rules";
import { restore_translation_line } from "./translation-output-restoration";

function restore(
  src: string,
  translation: string,
  overrides: Partial<Parameters<typeof restore_translation_line>[0]> = {},
): string {
  return restore_translation_line({
    restoration_text: src,
    prepared_text: src,
    translation,
    preserve_rule: null,
    target_language: "ZH",
    ...overrides,
  });
}

function custom_rule(sources: string[]): TextPreserveRule {
  return build_text_preserve_rule({
    mode: "CUSTOM",
    text_type: "NONE",
    entries: sources.map((src) => ({ src, info: "" })),
  });
}

describe("restore_translation_line", () => {
  it("按有序期望序列删除额外保护段，覆盖自定义、RenPy 与 RPGMaker 智能规则", () => {
    const rule = custom_rule(["<[^>]+>"]);
    expect(restore("A<1>B<3>C", "A<1>B<x><3><y>C", { preserve_rule: rule })).toBe("A<1>B<3>C");
    expect(restore("A<1>B<2>C", "A<1><x>B<3>C", { preserve_rule: rule })).toBe("A<1><x>B<3>C");

    const renpy = build_text_preserve_rule({ mode: "smart", text_type: "RENPY", entries: [] });
    const interp = '[items[0].get("]")]';
    expect(restore(`Hello ${interp}`, `你好 ${interp}[extra]`, { preserve_rule: renpy })).toBe(
      `你好 ${interp}`,
    );

    const rpg = build_text_preserve_rule({ mode: "smart", text_type: "RPGMAKER", entries: [] });
    expect(
      restore(String.raw`%sHPを%02d回復：\G`, String.raw`%sHP恢复了%02d%s点：\G\G`, {
        preserve_rule: rpg,
      }),
    ).toBe(String.raw`%sHP恢复了%02d点：\G`);
  });

  it("按匹配条件恢复反斜杠长度与圆圈数字，顺序或数值不匹配时原样保留", () => {
    expect(restore(String.raw`\\n[1] \\E`, String.raw`\n[1] \E`)).toBe(String.raw`\\n[1] \\E`);
    expect(restore(String.raw`\\a \\b`, String.raw`\b \a`)).toBe(String.raw`\b \a`);
    expect(restore("① 2 ㉑", "1 2 21")).toBe("① 2 ㉑");
    expect(restore("① 2", "1 3")).toBe("1 3");
  });

  it.each([
    ["源文日式钩括号", "「你好」", '"你好"', "JA", "「你好」"],
    ["CJK 归一弯双引号", "“你好”", '"你好"', "ZH", "「你好」"],
    ["行内全角空格", "甲　乙", "甲 乙", "ZH", "甲　乙"],
    ["含 CJK 原文译为 CJK 恢复半角", "甲:乙", "甲：乙", "ZH", "甲:乙"],
    ["非 CJK 原文译为 CJK 保留全角", "A:B", "A：B", "ZH", "A：B"],
    ["非 CJK 互译恢复半角", "A:B", "A：B", "EN", "A:B"],
    ["CJK 译为非 CJK 恢复全角", "A：B", "A:B", "EN", "A：B"],
    ["源文混用等价标点保持译文", "A:B：C", "A：B：C", "EN", "A：B：C"],
  ] as const)("%s", (_name, src, translation, target_language, expected) => {
    expect(restore(src, translation, { target_language })).toBe(expected);
  });

  it("标点稳定避开保护段，保护段内汉字不误判纯拉丁行，复合恢复保持幂等", () => {
    const rule = custom_rule(["<[^>]+>"]);
    expect(
      restore("<tag title=“name”>“text”", "<tag title=“name”>“译文”", { preserve_rule: rule }),
    ).toBe("<tag title=“name”>「译文」");
    expect(restore("<标签>A:B", "<标签>甲：乙", { preserve_rule: rule })).toBe("<标签>甲：乙");

    const src = String.raw`「①\\n」<x>`;
    const restored = restore(src, String.raw`“1\n”<extra><x>`, { preserve_rule: rule });
    expect(restore(src, restored, { preserve_rule: rule })).toBe(restored);
  });
});
