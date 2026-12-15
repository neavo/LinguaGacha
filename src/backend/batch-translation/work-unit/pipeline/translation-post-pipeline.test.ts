import { describe, expect, it } from "vitest";
import type {
  TextProcessingConfig,
  TextQualitySnapshot,
} from "../../../../shared/text/text-processing";
import { TranslationPostPipeline } from "./translation-post-pipeline";
import { TranslationPrePipeline } from "./translation-pre-pipeline";

function pair(
  quality_overrides: Partial<TextQualitySnapshot> = {},
  config_overrides: Partial<TextProcessingConfig> = {},
) {
  const quality: TextQualitySnapshot = {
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
    ...quality_overrides,
  };
  const config: TextProcessingConfig = {
    source_language: "JA",
    target_language: "ZH",
    ...config_overrides,
  };
  return {
    pre: new TranslationPrePipeline(quality),
    post: new TranslationPostPipeline(config, quality),
  };
}

describe("TranslationPostPipeline", () => {
  it("处理保护段、首尾空白、多行保留行与复合修复", () => {
    const { pre, post } = pair({
      text_preserve_mode: "custom",
      text_preserve_entries: [{ src: "<[^>]+>|\\\\n\\[\\d+\\]", info: "" }],
    });
    const run = (src: string, text_dst: string, name_src?: string) =>
      post.process_item(
        pre.process_item({
          src,
          ...(name_src === undefined ? {} : { name_src }),
          text_type: "TXT",
        }),
        {
          request_id: 0,
          text_dst,
          actor_dst: name_src ? "爱丽丝" : null,
        },
      ).dst;

    expect(run("<b>hello</b>", "<b><b>你好</b></b>")).toBe("<b>你好</b>");
    expect(run("  \\n[7]「①」\\n[8]  ", '  \\n[7]"1"\\n[8]  ')).toBe("  \\n[7]「①」\\n[8]  ");
    expect(run("A<1>①", "B<x><1>1")).toBe("B<1>①");
    expect(run("  <b>one</b>  \n\n  two  ", "<b>uno</b>\ndos", "Alice")).toBe(
      "  <b>uno</b>  \n\n  dos  ",
    );
    expect(run("line\n \n<skip>", "ok", "Alice")).toBe("ok\n \n<skip>");
    expect(run("\n\n  first  \nsecond\n　", "合并译文")).toBe("\n\n合并译文\n　");
    expect(run("\r\n「…………」\r\n", "模型改写\n成其他行数", "Alice")).toBe("\r\n「…………」\r\n");
    expect(run("<skip>", "模型改写\n成其他行数", "Alice")).toBe("<skip>");
  });

  it("译前/译后替换覆盖保护段，数字形式按恢复源文处理", () => {
    const { pre, post } = pair({
      text_preserve_mode: "custom",
      text_preserve_entries: [{ src: "<[^>]+>", info: "" }],
      pre_replacement_enable: true,
      pre_replacement_entries: [
        { src: "A", dst: "B", regex: false, case_sensitive: true },
        { src: "①", dst: "<Q>1", regex: false, case_sensitive: true },
      ],
      post_replacement_enable: true,
      post_replacement_entries: [{ src: "B", dst: "C", regex: false, case_sensitive: true }],
    });

    const replaced = pre.process_item({ src: "<A>hello</A>", text_type: "TXT" });
    expect(replaced.request_item?.text_src).toBe("<B>hello</B>");
    expect(
      post.process_item(replaced, { request_id: 0, text_dst: "<B>你好</B>", actor_dst: null }).dst,
    ).toBe("<C>你好</C>");

    const circled = pre.process_item({ src: "甲①", text_type: "TXT" });
    expect(
      post.process_item(circled, { request_id: 0, text_dst: "译<Q>1", actor_dst: null }).dst,
    ).toBe("译<Q>①");
  });

  it("在末尾恢复正文与姓名临时引用且不受替换改写，行数不一致时仍按 Item 恢复引用但跳过逐行数字恢复", () => {
    const { pre, post } = pair({
      pre_replacement_enable: true,
      pre_replacement_entries: [{ src: "uri", dst: "URI", regex: false, case_sensitive: true }],
      post_replacement_enable: true,
      post_replacement_entries: [{ src: "uri", dst: "URI", regex: false, case_sensitive: true }],
    });

    const ref_ctx = pre.process_item({
      src: "uri https://example.com/guide",
      name_src: "Alice data:image/png;base64,AAAA",
      text_type: "TXT",
    });
    expect(ref_ctx.request_item?.text_src).toBe("URI lg-uri/1");
    expect(
      post.process_item(ref_ctx, {
        request_id: 0,
        text_dst: "uri lg-uri/1",
        actor_dst: "爱丽丝 lg-uri/0",
      }),
    ).toEqual({
      dst: "URI https://example.com/guide",
      name_dst: "爱丽丝 data:image/png;base64,AAAA",
    });

    const mismatch_ref = pre.process_item({
      src: "第一行 https://example.com\n第二行",
      text_type: "TXT",
    });
    expect(
      post.process_item(mismatch_ref, { request_id: 0, text_dst: "合并 lg-uri/2", actor_dst: null })
        .dst,
    ).toBe("合并 https://example.com");

    const mismatch_num = pre.process_item({ src: "甲①\n乙②", text_type: "TXT" });
    expect(
      post.process_item(mismatch_num, { request_id: 0, text_dst: "1", actor_dst: null }).dst,
    ).toBe("1");
  });

  it("无姓名源行丢弃模型 actor，且保留语言残留字符交给校对判断", () => {
    for (const [source_language, dst] of [
      ["JA", "AっB"],
      ["KO", "A뿅B"],
      ["EN", "AっB뿅C"],
    ] as const) {
      const { pre, post } = pair({}, { source_language });
      const ctx = pre.process_item({ src: "hello", text_type: "TXT" }, 0, 2);
      expect(post.process_item(ctx, { request_id: 2, text_dst: dst, actor_dst: "旁白" })).toEqual({
        dst,
      });
    }
  });
});
