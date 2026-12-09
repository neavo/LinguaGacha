import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TextQualitySnapshot } from "../../../shared/text/text-processing";
import type { TranslationActor, TranslationRequestItem } from "./translation-item";
import { PromptBuilder } from "./work-unit-prompt-builder";

let builtin_root = "";

beforeAll(async () => {
  builtin_root = await mkdtemp(path.join(tmpdir(), "lg-prompt-"));
  for (const [language, sections] of [
    [
      "zh",
      {
        prefix: "翻译前缀",
        base: "请从 {source_language} 翻译到 {target_language}。",
        thinking: "规则分析",
        suffix: "输出 JSONLINE\n{translation_output_format}",
      },
    ],
    [
      "en",
      {
        prefix: "Translation prefix",
        base: "Translate from {source_language} to {target_language}.",
        thinking: "Rule analysis",
        suffix: "Return JSONLINE\n{translation_output_format}",
      },
    ],
  ] as const) {
    const dir = path.join(builtin_root, "translation_prompt", "template", language);
    const preset = path.join(builtin_root, "translation_prompt", "preset");
    await mkdir(dir, { recursive: true });
    await mkdir(preset, { recursive: true });
    await writeFile(
      path.join(preset, language === "zh" ? "中文.txt" : "English.txt"),
      sections.base,
    );
    for (const key of ["prefix", "thinking", "suffix"] as const) {
      await writeFile(path.join(dir, `${key}.txt`), sections[key], "utf-8");
    }
  }
});

afterAll(async () => {
  if (builtin_root) await rm(builtin_root, { force: true, recursive: true });
});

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

function line(overrides: {
  request_id?: number;
  text_src: string;
  actor_src?: TranslationActor;
}): TranslationRequestItem {
  return {
    request_id: overrides.request_id ?? 0,
    item_index: 0,
    text_src: overrides.text_src,
    actor_src: overrides.actor_src ?? null,
  };
}

describe("PromptBuilder", () => {
  it("按覆盖开关与自定义正文组合主提示词，增强开关与输出约束保持末尾", () => {
    for (const [app_language, prefix, target, enhancement, suffix] of [
      ["ZH", "翻译前缀", "中文", "规则分析", "输出 JSONLINE"],
      ["EN", "Translation prefix", "Chinese", "Rule analysis", "Return JSONLINE"],
    ] as const) {
      for (const prompt_enhancement_enable of [true, false]) {
        const custom = new PromptBuilder(
          builtin_root,
          { app_language, source_language: "JA", target_language: "ZH", prompt_enhancement_enable },
          quality({
            translation_prompt_enable: true,
            translation_prompt: "自定义：{target_language}",
          }),
          [],
        ).build_main("text");
        expect(custom).toContain(`${prefix}\n自定义：${target}`);
        expect(custom.includes(enhancement)).toBe(prompt_enhancement_enable);
        if (prompt_enhancement_enable) expect(custom).toContain(`${enhancement}\n\n${suffix}`);
        expect(custom).toMatch(/\{"id":<ID>,"text":"[^\n]+"\}\n```$/u);
      }
    }

    const fallback = new PromptBuilder(
      builtin_root,
      { app_language: "ZH", source_language: "JA", target_language: "ZH" },
      quality({ translation_prompt_enable: true, translation_prompt: null }),
      [],
    ).build_main();
    expect(fallback).toContain("翻译前缀\n请从 日文 翻译到 中文。\n\n");
  });

  it("非中文界面回退英文模板，未限定源语言使用泛称，非法目标语言报错", () => {
    const make = (source_language: string, target_language: string) =>
      new PromptBuilder(
        builtin_root,
        { app_language: "JA", source_language, target_language } as never,
        quality(),
        [],
      );
    expect(make("ALL", "ZH-HANT").build_main()).toContain(
      "Translate from Source to Traditional Chinese.",
    );
    expect(make("unknown", "EN").build_main()).toContain("Translate from Source to English.");
    expect(() => make("JA", "ALL").build_main()).toThrowError(
      expect.objectContaining({ code: "language.unsupported_all_target_language" }),
    );
    expect(() => make("JA", "unknown").build_main()).toThrowError(
      expect.objectContaining({ code: "language.invalid_target_language" }),
    );
    const en = make("JA", "ZH").generate_prompt(
      [line({ text_src: "hello" })],
      "text",
      [],
      [{ src: "previous" }],
      [{ src: "following" }],
    );
    expect(en.messages[1]?.content).toContain("Preceding context (for reference only):");
    expect(en.messages[1]?.content).toContain("Following context (for reference only):");
  });

  it("纯文本模式注入前后文、已激活术语与控制符样本，并转义条目内换行", () => {
    const builder = new PromptBuilder(
      builtin_root,
      { app_language: "ZH", source_language: "JA", target_language: "ZH" },
      quality({
        glossary_entries: [
          { src: "UNUSED", dst: "不注入", info: "", case_sensitive: true },
          { src: "Alice", dst: "爱丽丝", info: "女性人名", case_sensitive: false },
        ],
      }),
      [{ entry_id: "alice", src: "Alice", dst: "爱丽丝", info: "女性人名", case_sensitive: false }],
    );
    const result = builder.generate_prompt(
      [line({ request_id: 3, text_src: "Alice\\n[1]\n续行" })],
      "text",
      ["\\n[1]", "<b>", "\\n[1]", ""],
      [{ src: "上一句" }],
      [{ src: "下一句" }],
    );
    const user = String(result.messages[1]?.content);
    expect(user.indexOf("上一句")).toBeLessThan(user.indexOf("下一句"));
    expect(user.indexOf("下一句")).toBeLessThan(user.indexOf("Alice -> 爱丽丝 #女性人名"));
    expect(user).not.toContain("UNUSED -> 不注入");
    expect(user).toContain("\n\\n[1], <b>\n");
    expect(user).toContain('{"id":3,"text":"Alice\\\\n[1]\\n续行"}');
    expect(user.match(/\{"id":/gu)).toHaveLength(1);
    expect(user.split("```jsonline")[1]).not.toMatch(/上一句|下一句/);

    const empty = new PromptBuilder(
      builtin_root,
      { app_language: "ZH", source_language: "JA", target_language: "ZH" },
      quality(),
      [],
    ).generate_prompt([line({ text_src: "plain" })], "text", [], [], []);
    expect(empty.console_log).toEqual([]);
  });

  it("含姓名请求切换 actor/text 输出格式并写入已激活术语", () => {
    const result = new PromptBuilder(
      builtin_root,
      { app_language: "ZH", source_language: "JA", target_language: "ZH" },
      quality(),
      [{ entry_id: "name", src: "虎鉄", dst: "虎铁", info: "男性人名", case_sensitive: false }],
    ).generate_prompt(
      [
        line({ request_id: 0, text_src: "こんにちは", actor_src: "虎鉄" }),
        line({ request_id: 1, text_src: "地の文", actor_src: null }),
      ],
      "actor_text",
      [],
      [],
      [],
    );
    expect(result.messages[0]?.content).toMatch(/"actor":"[^"\n]+","text":"[^"\n]+"/u);
    expect(result.messages[1]?.content).toContain('{"id":0,"actor":"虎鉄","text":"こんにちは"}');
    expect(result.messages[1]?.content).toContain('{"id":1,"actor":null,"text":"地の文"}');
    expect(result.messages[1]?.content).toContain("虎鉄 -> 虎铁 #男性人名");
  });

  it("专用翻译模型强制使用中文语言全称，不受界面语言影响", () => {
    const builder = new PromptBuilder(
      "unused",
      { app_language: "EN", source_language: "JA", target_language: "ZH-HANT" },
      quality(),
      [{ entry_id: "hp", src: "HP", dst: "生命值", info: "属性", case_sensitive: true }],
    );
    const result = builder.generate_dedicated_prompt(
      "index-translate",
      [line({ text_src: "HP" })],
      ["{v0}"],
    );
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.content).toContain("请将以下日文文本翻译成中文（繁体）");
    expect(result.console_log).toContain("【硬性要求】专名/术语对照: HP→生命值");
    expect(builder.build_dedicated_log_preview("index-translate")).toContain(
      "请将以下日文文本翻译为中文（繁体）",
    );
  });
});
