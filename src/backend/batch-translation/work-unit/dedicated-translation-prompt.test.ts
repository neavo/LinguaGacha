import { describe, expect, it } from "vitest";

import {
  build_dedicated_translation_log_preview,
  build_dedicated_translation_prompt,
  build_dedicated_translation_test_messages,
} from "./dedicated-translation-prompt";

describe("专用翻译模型中文提示词策略", () => {
  it("Sakura 2.0 仅发单条 user 指令，按有无术语切换模板", () => {
    const plain = build_dedicated_translation_prompt("sakura", {
      src: "おはよう",
      item_count: 1,
      source_language: "日文",
      target_language: "中文",
      glossary: [],
      samples: [],
    });
    expect(plain).toEqual({
      messages: [{ role: "user", content: "将下面的日文文本翻译成中文：\nおはよう" }],
      console_log: [],
    });

    const with_glossary = build_dedicated_translation_prompt("sakura", {
      src: "HP",
      item_count: 1,
      source_language: "日文",
      target_language: "中文",
      glossary: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "stat", case_sensitive: true }],
      samples: [],
    });
    expect(with_glossary).toEqual({
      messages: [
        {
          role: "user",
          content:
            "根据以下术语表（可以为空）：\nHP->生命值 #stat\n将下面的日文文本根据对应关系和备注翻译成中文：\nHP",
        },
      ],
      console_log: ["HP->生命值 #stat"],
    });
  });

  it("Index-Translate 无约束走默认中文指令，有术语/占位符/多条时走 instTrans 模板", () => {
    const plain = build_dedicated_translation_prompt("index-translate", {
      src: "こんにちは",
      item_count: 1,
      source_language: "日文",
      target_language: "中文",
      glossary: [],
      samples: [],
    });
    expect(plain).toEqual({
      messages: [
        {
          role: "user",
          content: "请将以下日文文本翻译为中文，直接输出翻译结果，不要进行任何解释：\n\nこんにちは",
        },
      ],
      console_log: [],
    });

    const constrained = build_dedicated_translation_prompt("index-translate", {
      src: "HP {v0}\n次行",
      item_count: 2,
      source_language: "",
      target_language: "中文（繁体）",
      glossary: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "属性", case_sensitive: true }],
      samples: ["{v0}", "{v0}"],
    });
    expect(constrained.messages).toHaveLength(1);
    expect(constrained.messages[0]?.role).toBe("user");
    expect(constrained.messages[0]?.content).toContain(
      "请将以下文本翻译成中文（繁体），并且严格遵循所有约束要求。",
    );
    expect(constrained.messages[0]?.content).toContain("【硬性要求】专名/术语对照: HP→生命值");
    expect(constrained.messages[0]?.content).toContain("【注意】术语备注: HP→生命值（属性）");
    expect(constrained.messages[0]?.content).toContain(
      "【硬性要求】保留源文中的占位符与控制字符不变: {v0}",
    );
    expect(constrained.messages[0]?.content).toContain(
      "【硬性要求】保留源文的分段与换行结构不变，逐行对应翻译",
    );
    expect(constrained.console_log).toEqual([
      "【硬性要求】专名/术语对照: HP→生命值",
      "【注意】术语备注: HP→生命值（属性）",
      "【硬性要求】保留源文中的占位符与控制字符不变: {v0}",
    ]);
  });

  it("Hy-MT3 仅发单条中文 user 指令，按有无术语切换默认与术语模板", () => {
    const plain = build_dedicated_translation_prompt("hy-mt3", {
      src: "おはよう",
      item_count: 1,
      source_language: "日文",
      target_language: "英文",
      glossary: [],
      samples: [],
    });
    expect(plain).toEqual({
      messages: [
        {
          role: "user",
          content: "将以下文本翻译为英文，注意只需要输出翻译后的结果，不要额外解释：\n\nおはよう",
        },
      ],
      console_log: [],
    });

    const with_glossary = build_dedicated_translation_prompt("hy-mt3", {
      src: "HP",
      item_count: 1,
      source_language: "日文",
      target_language: "中文",
      glossary: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: true }],
      samples: [],
    });
    expect(with_glossary).toEqual({
      messages: [
        {
          role: "user",
          content:
            "参考下面的翻译：\nHP 翻译成 生命值\n将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\nHP",
        },
      ],
      console_log: ["HP 翻译成 生命值"],
    });
  });

  it("启动日志预览与模型连通性测试消息复用各自默认指令", () => {
    for (const provider of ["sakura", "index-translate", "hy-mt3"] as const) {
      const preview = build_dedicated_translation_log_preview(provider, "日文", "中文");
      const test_messages = build_dedicated_translation_test_messages(provider);
      expect(test_messages).toHaveLength(1);
      expect(test_messages[0]?.role).toBe("user");
      expect(test_messages[0]?.content.startsWith(preview)).toBe(true);
    }
  });
});
