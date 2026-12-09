import { describe, expect, it } from "vitest";
import {
  build_dedicated_translation_log_preview,
  build_dedicated_translation_prompt,
  build_dedicated_translation_test_messages,
} from "./dedicated-translation-prompt";

describe("专用翻译模型中文提示词策略", () => {
  it.each([
    [
      "sakura",
      "将下面的日文文本翻译成中文：\nおはよう",
      "根据以下术语表（可以为空）：\nHP->生命值 #stat\n将下面的日文文本根据对应关系和备注翻译成中文：\nHP",
      ["HP->生命值 #stat"],
    ],
    [
      "hy-mt3",
      "将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\nおはよう",
      "参考下面的翻译：\nHP 翻译成 生命值\n将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\nHP",
      ["HP 翻译成 生命值"],
    ],
  ] as const)("%s 单条 user 指令按有无术语切换模板", (provider, plain_text, gloss_text, log) => {
    expect(
      build_dedicated_translation_prompt(provider, {
        src: "おはよう",
        item_count: 1,
        source_language: "日文",
        target_language: "中文",
        glossary: [],
        samples: [],
      }),
    ).toEqual({ messages: [{ role: "user", content: plain_text }], console_log: [] });

    expect(
      build_dedicated_translation_prompt(provider, {
        src: "HP",
        item_count: 1,
        source_language: "日文",
        target_language: "中文",
        glossary: [
          { entry_id: "hp", src: "HP", dst: "生命值", info: "stat", case_sensitive: true },
        ],
        samples: [],
      }),
    ).toEqual({ messages: [{ role: "user", content: gloss_text }], console_log: [...log] });
  });

  it("Index-Translate 按约束切换 instTrans 模板，且三类专用模型测试消息复用默认指令", () => {
    const plain = build_dedicated_translation_prompt("index-translate", {
      src: "こんにちは",
      item_count: 1,
      source_language: "日文",
      target_language: "中文",
      glossary: [],
      samples: [],
    });
    expect(plain.messages).toEqual([
      {
        role: "user",
        content: "请将以下日文文本翻译为中文，直接输出翻译结果，不要进行任何解释：\n\nこんにちは",
      },
    ]);

    const constrained = build_dedicated_translation_prompt("index-translate", {
      src: "HP {v0}\n次行",
      item_count: 2,
      source_language: "",
      target_language: "中文（繁体）",
      glossary: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "属性", case_sensitive: true }],
      samples: ["{v0}", "{v0}"],
    });
    expect(constrained.messages[0]?.content).toContain("严格遵循所有约束要求");
    expect(constrained.messages[0]?.content).toContain("逐行对应翻译");
    expect(constrained.console_log).toEqual([
      "【硬性要求】专名/术语对照: HP→生命值",
      "【注意】术语备注: HP→生命值（属性）",
      "【硬性要求】保留源文中的占位符与控制字符不变: {v0}",
    ]);

    for (const provider of ["sakura", "index-translate", "hy-mt3"] as const) {
      const preview = build_dedicated_translation_log_preview(provider, "日文", "中文");
      const msgs = build_dedicated_translation_test_messages(provider);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.role).toBe("user");
      expect(msgs[0]?.content.startsWith(preview)).toBe(true);
    }
  });
});
