import { describe, expect, it } from "vitest";
import type { TextQualitySnapshot } from "../../../../shared/text/text-processing";
import { TranslationPrePipeline } from "./translation-pre-pipeline";

function quality(overrides: Partial<TextQualitySnapshot> = {}): TextQualitySnapshot {
  return {
    glossary_enable: true,
    glossary_entries: [],
    text_preserve_mode: "off",
    text_preserve_entries: [],
    pre_replacement_enable: false,
    pre_replacement_entries: [],
    post_replacement_enable: false,
    post_replacement_entries: [],
    translation_prompt_enable: false,
    translation_prompt: "",
    ...overrides,
  };
}

describe("TranslationPrePipeline", () => {
  it("保护规则按快照隔离：完全保护行无姓名跳过请求、有姓名送出，关闭模式不触发整行保护", () => {
    const custom = new TranslationPrePipeline(
      quality({
        text_preserve_mode: "custom",
        text_preserve_entries: [{ src: "<[^>]+>", info: "" }],
      }),
    );
    expect(custom.process_item({ src: "hello <tag>", file_type: "TXT" }).samples).toEqual([
      "<tag>",
    ]);
    expect(custom.process_item({ src: "hello <other>", file_type: "TXT" }).samples).toEqual([
      "<other>",
    ]);

    const mixed = custom.process_item(
      { src: "<skip>\n  hello  \n\nworld\n", file_type: "TXT" },
      4,
      9,
    );
    expect(mixed.request_item).toMatchObject({
      request_id: 9,
      item_index: 4,
      text_src: "hello\nworld",
    });
    expect(mixed.samples).toEqual([]);

    const preserved = custom.process_item({ src: "<b></b>", file_type: "TXT" });
    expect(preserved.request_item).toBeNull();
    expect(preserved.prepared_lines[0]?.state).toBe("preserved");
    expect(
      custom.process_item({ src: "<b></b>", name_src: "Alice", file_type: "TXT" }).request_item,
    ).toMatchObject({ text_src: "<b></b>", actor_src: "Alice" });

    const off = new TranslationPrePipeline(
      quality({ text_preserve_mode: "off", text_preserve_entries: [{ src: "<[^>]+>", info: "" }] }),
    );
    const off_ctx = off.process_item({ src: "<b></b>", file_type: "TXT" });
    expect(off_ctx.samples).toEqual([]);
    expect(off_ctx.request_item?.text_src).toBe("<b></b>");
    expect(off_ctx.prepared_lines[0]?.state).toBe("translatable");
  });

  it("保持 Unicode 原形、不混入姓名前缀，并执行译前替换", () => {
    const plain = new TranslationPrePipeline(quality());
    const unicode = "ＡＢＣ１２３ ｶﾞ Cafe\u0301";
    expect(
      plain.process_item({ src: unicode, name_src: "Alice", file_type: "TXT" }).request_item,
    ).toMatchObject({
      text_src: unicode,
      actor_src: "Alice",
    });

    const replaced = new TranslationPrePipeline(
      quality({
        pre_replacement_enable: true,
        pre_replacement_entries: [
          { src: "hello", dst: "你好", regex: false, case_sensitive: true },
        ],
      }),
    );
    expect(replaced.process_item({ src: "hello", file_type: "TXT" }).request_item?.text_src).toBe(
      "你好",
    );
  });

  it("在 work unit 内按前文、姓名和正文顺序投影文本引用", () => {
    const pipeline = new TranslationPrePipeline(quality());
    const precedings = pipeline.project_context_items([
      { src: "前文 https://example.com", file_type: "TXT" },
    ]);
    const context = pipeline.process_item({
      src: "查看 image.png",
      name_src: "Alice data:image/png;base64,AAAA",
      file_type: "TXT",
    });

    expect(precedings[0]?.src).toBe("前文 lg-uri/0");
    expect(context.request_item).toMatchObject({
      text_src: "查看 lg-uri/2",
      actor_src: "Alice lg-uri/1",
    });
    expect(context.reference_mappings).toEqual([{ token: "lg-uri/2", value: "image.png" }]);
    expect(context.actor_reference_mappings).toEqual([
      { token: "lg-uri/1", value: "data:image/png;base64,AAAA" },
    ]);
    expect(context.samples).toEqual(["lg-uri/1", "lg-uri/2"]);
  });
});
