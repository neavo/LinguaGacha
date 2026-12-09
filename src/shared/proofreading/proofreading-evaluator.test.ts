import { describe, expect, it } from "vitest";

import type { QualitySnapshot } from "../quality/quality-rule-state";
import {
  buildProofreadingEvaluationContext,
  evaluateProofreadingItem,
} from "./proofreading-evaluator";
import type { ItemNameField } from "../../domain/item";
import type { ConfiguredSourceLanguageCode, TargetLanguageCode } from "../../domain/language";

function create_quality(overrides: Partial<QualitySnapshot> = {}): QualitySnapshot {
  return {
    glossary: { enabled: false, mode: "custom", revision: 0, entries: [] },
    pre_replacement: { enabled: false, mode: "custom", revision: 0, entries: [] },
    post_replacement: { enabled: false, mode: "custom", revision: 0, entries: [] },
    text_preserve: { enabled: false, mode: "off", revision: 0, entries: [] },
    ...overrides,
  };
}

function rule_slot<T>(
  entries: T[],
  options: { enabled?: boolean; mode?: "off" | "smart" | "custom" } = {},
) {
  return {
    enabled: options.enabled ?? true,
    mode: options.mode ?? "custom",
    revision: 1,
    entries,
  };
}

function evaluate(args: {
  src: string;
  dst: string;
  sourceLanguage: ConfiguredSourceLanguageCode;
  targetLanguage?: TargetLanguageCode;
  quality?: QualitySnapshot;
  name_src?: ItemNameField;
  name_dst?: ItemNameField;
  fileType?: string;
}) {
  const quality = args.quality ?? create_quality();
  return evaluateProofreadingItem({
    item: {
      item_id: 1,
      file_path: "chapter.txt",
      internal_file_path: null,
      row_number: 1,
      src: args.src,
      dst: args.dst,
      name_src: args.name_src ?? null,
      name_dst: args.name_dst ?? null,
      status: "PROCESSED",
      file_type: args.fileType ?? "TXT",
    },
    quality,
    quality_context: buildProofreadingEvaluationContext(quality),
    processingConfig: {
      source_language: args.sourceLanguage,
      target_language: args.targetLanguage ?? "ZH",
    },
    sample_rule_cache: new Map(),
  });
}

function codes(args: Parameters<typeof evaluate>[0]): string[] {
  return evaluate(args).warnings.map((w) => w.code);
}

describe("proofreading-evaluator", () => {
  it.each([
    ['[items[0].get("]")]', []],
    [
      '[items[1].get("]")]',
      [
        {
          code: "TEXT_PRESERVE",
          target_field: "dst",
          source_fragments: ['[items[0].get("]")]'],
          translation_fragments: ['[items[1].get("]")]'],
        },
      ],
    ],
  ])("Ren’Py 校对比较完整插值：%s", (interpolation, warnings) => {
    const quality = create_quality({
      text_preserve: rule_slot([], { mode: "smart" }),
    });
    expect(
      evaluate({
        src: 'Hello [items[0].get("]")]',
        dst: `你好 ${interpolation}`,
        sourceLanguage: "EN",
        quality,
        fileType: "RENPY",
      }).warnings,
    ).toEqual(warnings);
  });

  it("禁用规则仍通过真实编译校验", () => {
    const quality = create_quality({
      pre_replacement: rule_slot([{ entry_id: "bad", src: "(", dst: "x", regex: true }], {
        enabled: false,
        mode: "off",
      }),
    });
    expect(() => buildProofreadingEvaluationContext(quality)).toThrow(
      "Quality rule regex is invalid.",
    );
  });

  it("译前替换正向作用于保护段、换行和标点，且不逆向解释译后替换", () => {
    // 译前替换引入换行按组合后的实际行比较。
    const line_pre = create_quality({
      pre_replacement: rule_slot([
        { entry_id: "r1", src: "token", dst: "原文\n<A>", regex: false, case_sensitive: true },
      ]),
    });
    expect(
      codes({ src: "token", dst: "译文\n<A>", sourceLanguage: "EN", quality: line_pre }),
    ).toEqual(["LINE_COUNT_MISMATCH"]);

    // 标点检查基于译前替换后的源文。
    const punct_pre = create_quality({
      pre_replacement: rule_slot([
        { entry_id: "open", src: "「", dst: "", regex: false, case_sensitive: true },
      ]),
    });
    expect(
      codes({ src: "「こんにちは", dst: "你好", sourceLanguage: "JA", quality: punct_pre }),
    ).not.toContain("PUNCTUATION_MISMATCH");
    expect(
      codes({ src: "「こんにちは", dst: "「你好", sourceLanguage: "JA", quality: punct_pre }),
    ).toContain("PUNCTUATION_MISMATCH");

    // 译前替换后的首尾保护段与逐行正则替换。
    const tag_pre = create_quality({
      pre_replacement: rule_slot([
        { entry_id: "a", src: "A", dst: "X", regex: false, case_sensitive: true },
        { entry_id: "q", src: '^"', dst: "<Q>", regex: true, case_sensitive: true },
      ]),
      text_preserve: rule_slot([{ entry_id: "tag", src: "<[^>]+>" }]),
    });
    expect(
      codes({ src: "<A>hello</A>", dst: "<X>你好</X>", sourceLanguage: "EN", quality: tag_pre }),
    ).not.toContain("TEXT_PRESERVE");
    expect(
      codes({ src: "<A>hello</A>", dst: "<A>你好</A>", sourceLanguage: "EN", quality: tag_pre }),
    ).toContain("TEXT_PRESERVE");
    expect(
      codes({ src: '"one\n"two', dst: "<Q>一\n<Q>二", sourceLanguage: "EN", quality: tag_pre }),
    ).not.toContain("TEXT_PRESERVE");

    // 译后替换不逆向作用于最终译文检查。
    const post_only = create_quality({
      post_replacement: rule_slot(
        [{ entry_id: "q", src: '^"', dst: "「", regex: true, case_sensitive: true }],
        {
          mode: "off",
        },
      ),
      text_preserve: rule_slot([{ entry_id: "q", src: '\\^"', info: "" }]),
    });
    expect(
      codes({ src: '"source', dst: "「译文", sourceLanguage: "EN", quality: post_only }),
    ).not.toContain("TEXT_PRESERVE");
  });

  it("标点按整条正文比较并排除保护段与资源，行数警告在 IMAGE 类型下豁免", () => {
    expect(
      codes({ src: "「こんにちは\n世界」", dst: "“你好世界”", sourceLanguage: "JA" }),
    ).not.toContain("PUNCTUATION_MISMATCH");

    const quality = create_quality({
      text_preserve: rule_slot([{ entry_id: "tag", src: "<[^>]+>" }]),
    });
    const item = evaluate({
      src: '「こんにちは」<tag value="(x)"> https://example.com/a(1).png',
      dst: '“你好”<tag value="[]"> https://example.com/b(2)(3).png',
      sourceLanguage: "JA",
      quality,
    });
    expect(item.warnings.map((w) => w.code)).toContain("TEXT_PRESERVE");
    expect(item.warnings.map((w) => w.code)).not.toContain("PUNCTUATION_MISMATCH");

    expect(codes({ src: "a\nb", dst: "甲", sourceLanguage: "EN" })).toContain(
      "LINE_COUNT_MISMATCH",
    );
    expect(codes({ src: "a\nb", dst: "甲\n乙", sourceLanguage: "EN" })).not.toContain(
      "LINE_COUNT_MISMATCH",
    );
    expect(
      codes({ src: "a\nb", dst: "甲", sourceLanguage: "EN", fileType: "IMAGE" }),
    ).not.toContain("LINE_COUNT_MISMATCH");
  });

  it("外文残留按目标语言保留完整片段，并排除保护段与资源引用", () => {
    const quality = create_quality({
      text_preserve: rule_slot([{ entry_id: "p", src: "\\{[^}]+\\}" }]),
    });
    expect(
      evaluate({
        src: "{PLAYER} source https://example.com/image.png",
        dst: "{OpenAI} 中文か\u3099，OpenAI，текст https://example.com/image.png",
        sourceLanguage: "EN",
        targetLanguage: "ZH",
        quality,
      }).warnings.find((w) => w.code === "FOREIGN_CHAR_RESIDUE"),
    ).toEqual({
      code: "FOREIGN_CHAR_RESIDUE",
      target_field: "dst",
      fragments: ["か\u3099", "OpenAI", "текст"],
    });
    expect(
      codes({ src: "source", dst: "かな", sourceLanguage: "EN", targetLanguage: "JA" }),
    ).not.toContain("FOREIGN_CHAR_RESIDUE");
  });

  it("文本保护按行精确比较原始片段，并同时输出相似度与术语未应用证据", () => {
    const quality = create_quality({
      glossary: rule_slot([{ entry_id: "hp", src: "HP", dst: "生命值" }]),
      text_preserve: rule_slot([
        { entry_id: "player", src: "\\{[^}]+\\}" },
        { entry_id: "tag", src: "<[^>]+>" },
        { entry_id: "line", src: "A\\nB" },
      ]),
    });

    const combined = evaluate({
      src: "HP {PLAYER} 東京",
      dst: "HP {PLAYER2} 東京あ",
      sourceLanguage: "JA",
      quality,
    });
    expect(combined.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["TEXT_PRESERVE", "SIMILARITY", "GLOSSARY"]),
    );
    expect(combined.glossary_applications).toMatchObject([
      {
        src: "HP",
        dst: "生命值",
        fields: [{ source_field: "src", target_field: "dst", applied: false }],
      },
    ]);
    expect(combined.warnings.find((w) => w.code === "TEXT_PRESERVE")).toEqual({
      code: "TEXT_PRESERVE",
      target_field: "dst",
      source_fragments: ["{PLAYER}"],
      translation_fragments: ["{PLAYER2}"],
    });

    // 跨行规则不跨行匹配，保护片段内空白与行位置均精确比较。
    expect(codes({ src: "A\nB", dst: "A\nX", sourceLanguage: "EN", quality })).not.toContain(
      "TEXT_PRESERVE",
    );
    expect(
      evaluate({
        src: "source <A B>",
        dst: "译文 <AB>",
        sourceLanguage: "EN",
        quality,
      }).warnings.find((w) => w.code === "TEXT_PRESERVE"),
    ).toEqual({
      code: "TEXT_PRESERVE",
      target_field: "dst",
      source_fragments: ["<A B>"],
      translation_fragments: ["<AB>"],
    });
    expect(codes({ src: "<A>\ntext", dst: "text\n<A>", sourceLanguage: "EN", quality })).toContain(
      "TEXT_PRESERVE",
    );
  });

  it("姓名与正文分别保留残留/保护/标点/术语证据，且姓名不走译前替换并允许原名与换行差异", () => {
    const quality = create_quality({
      glossary: rule_slot([{ entry_id: "alice", src: "Alice", dst: "艾丽丝" }]),
      pre_replacement: rule_slot([{ entry_id: "r", src: "<A>", dst: "<B>", regex: false }]),
      text_preserve: rule_slot([
        { entry_id: "player", src: "\\{[^}]+\\}" },
        { entry_id: "tag", src: "<[^>]+>" },
      ]),
    });

    // 正文与姓名并存时各自产出独立 target_field 证据。
    expect(
      evaluate({
        src: "正文 {PLAYER}",
        dst: "正文かな {BODY}",
        name_src: "Alice（幼年）{PLAYER}",
        name_dst: "かな {NAME}",
        sourceLanguage: "JA",
        quality,
      }).warnings,
    ).toEqual([
      { code: "FOREIGN_CHAR_RESIDUE", target_field: "dst", fragments: ["かな"] },
      { code: "FOREIGN_CHAR_RESIDUE", target_field: "name_dst", fragments: ["かな"] },
      { code: "SIMILARITY", target_field: "dst" },
      { code: "GLOSSARY", target_field: "name_dst" },
      {
        code: "TEXT_PRESERVE",
        target_field: "dst",
        source_fragments: ["{PLAYER}"],
        translation_fragments: ["{BODY}"],
      },
      {
        code: "TEXT_PRESERVE",
        target_field: "name_dst",
        source_fragments: ["{PLAYER}"],
        translation_fragments: ["{NAME}"],
      },
      { code: "PUNCTUATION_MISMATCH", target_field: "name_dst" },
    ]);

    // 姓名使用原始整段保护（不经过译前替换，可跨行匹配），空译名跳过新增比较但保留术语缺失。
    expect(
      evaluate({
        src: "hello <A>",
        dst: "你好 <B>",
        name_src: "Alice <A>",
        name_dst: "艾丽丝 <B>",
        sourceLanguage: "EN",
        quality,
      }).warnings,
    ).toEqual([
      {
        code: "TEXT_PRESERVE",
        target_field: "name_dst",
        source_fragments: ["<A>"],
        translation_fragments: ["<B>"],
      },
    ]);
    expect(
      evaluate({
        src: "Alice",
        dst: "旧译名",
        name_src: "Alice（幼年）<A\nB>",
        name_dst: "",
        sourceLanguage: "EN",
        quality,
      }).warnings,
    ).toEqual([
      { code: "GLOSSARY", target_field: "dst" },
      { code: "GLOSSARY", target_field: "name_dst" },
    ]);

    // 姓名允许原名相似及换行差异，且满足同形术语不豁免外文残留。
    expect(
      evaluate({
        src: "",
        dst: "",
        name_src: "Alice\nSmith https://example.com/(a)",
        name_dst: "Alice Smith https://example.com/(a)",
        sourceLanguage: "EN",
        targetLanguage: "EN",
      }).warnings,
    ).toEqual([]);
    expect(
      evaluate({
        src: "",
        dst: "",
        name_src: "Alice",
        name_dst: "Alice",
        sourceLanguage: "EN",
        quality: create_quality({
          glossary: rule_slot([{ entry_id: "a", src: "Alice", dst: "Alice" }]),
        }),
      }).warnings,
    ).toEqual([{ code: "FOREIGN_CHAR_RESIDUE", target_field: "name_dst", fragments: ["Alice"] }]);
  });

  it.each([
    ["https://example.com/a.png", "", ["https://example.com/a.png"], []],
    [
      "https://example.com/a.png",
      "https://example.com/b.png",
      ["https://example.com/a.png"],
      ["https://example.com/b.png"],
    ],
    [
      "https://example.com/a.png https://example.com/a.png",
      "https://example.com/a.png",
      ["https://example.com/a.png"],
      [],
    ],
    [
      "https://example.com/a.png https://example.com/b.png",
      "https://example.com/b.png https://example.com/a.png",
      ["https://example.com/a.png", "https://example.com/b.png"],
      ["https://example.com/b.png", "https://example.com/a.png"],
    ],
    ["", "https://example.com/a.png", [], ["https://example.com/a.png"]],
  ])(
    "资源引用按值、数量和顺序检查正文与姓名：%s → %s",
    (src, dst, source_fragments, translation_fragments) => {
      for (const field of ["dst", "name_dst"] as const) {
        const input =
          field === "dst"
            ? { src: `原文 ${src}`, dst: `译文 ${dst}` }
            : { src: "原文", dst: "译文", name_src: `原名 ${src}`, name_dst: `译名 ${dst}` };
        expect(evaluate({ ...input, sourceLanguage: "JA" }).warnings).toEqual([
          { code: "TEXT_PRESERVE", target_field: field, source_fragments, translation_fragments },
        ]);
      }
    },
  );

  it("资源跨行移动报错、被保护段包裹时去重、资源后正文保留检查且不受译前替换破坏", () => {
    const url = "https://example.com/a.png";
    expect(
      evaluate({ src: `原文 ${url}\n正文`, dst: `译文\n正文 ${url}`, sourceLanguage: "JA" })
        .warnings,
    ).toEqual([
      {
        code: "TEXT_PRESERVE",
        target_field: "dst",
        source_fragments: [url],
        translation_fragments: [url],
      },
    ]);

    const wrapped = create_quality({
      text_preserve: rule_slot([{ entry_id: "b", src: "\\[[^\\]]+\\]" }]),
    });
    expect(
      evaluate({
        src: `原文 [${url}]`,
        dst: "译文 [https://example.com/b.png]",
        sourceLanguage: "JA",
        quality: wrapped,
      }).warnings,
    ).toEqual([
      {
        code: "TEXT_PRESERVE",
        target_field: "dst",
        source_fragments: [`[${url}]`],
        translation_fragments: ["[https://example.com/b.png]"],
      },
    ]);

    // 资源后的普通文字仍接受残留检查；译前替换不破坏资源边界。
    expect(
      evaluate({
        src: "本文 https://example.com/a 原文",
        dst: "译文 https://example.com/a カナ",
        sourceLanguage: "JA",
      }).warnings,
    ).toEqual([{ code: "FOREIGN_CHAR_RESIDUE", target_field: "dst", fragments: ["カナ"] }]);
    expect(
      evaluate({
        src: "参照 https://example.com/(a)",
        dst: "参考 https://example.com/(a)",
        sourceLanguage: "JA",
        quality: create_quality({
          pre_replacement: rule_slot([{ entry_id: "colon", src: ":", dst: "：", regex: false }]),
        }),
      }).warnings,
    ).toEqual([]);
  });
});
