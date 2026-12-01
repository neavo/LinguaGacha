import { expect, it } from "vitest";
import {
  generated_members,
  quote_renpy_python_string,
  quote_renpy_say,
  quote_renpy_string,
  renpy_language_script,
  renpy_string_entry,
  RENPY_FONT_FILE,
  RENPY_GENERATED_MARKER,
} from "./generated";

it("语言引导脚本在覆盖与独立 tl 模式下均清空写死的启动语言", () => {
  const base = renpy_language_script(null);
  expect(base.startsWith(RENPY_GENERATED_MARKER + "\n")).toBe(true);
  expect(base).toContain("persistent._linguagacha_base_language");
  expect(base).toContain("_preferences.language = None");
  expect(base).toContain("    config.language = None\n");

  const tl = renpy_language_script("schinese");
  expect(tl.startsWith(RENPY_GENERATED_MARKER + "\n")).toBe(true);
  expect(tl).toContain("persistent._linguagacha_tl_language");
  expect(tl).toContain('_preferences.language = u"schinese"');
  expect(tl).toContain("    config.language = None\n");
});

it("对白与字符串表均输出明文 UTF-8，保留词法与控制符转义", () => {
  expect(quote_renpy_say('  中文🙂\\n\n\0"')).toBe(
    String.raw`"\u0020\u0020中文🙂\\\u006e\n\u0000\""`,
  );
  expect(quote_renpy_string('中文🙂\n\t\r\0\u2028"\\')).toBe(
    String.raw`"中文🙂\n\t\r\u0000\u2028\"\\"`,
  );
  expect(quote_renpy_python_string("中文字体.ttf")).toBe('u"中文字体.ttf"');
  expect(renpy_string_entry("Hello\nWorld", "你好\n世界")).toBe(
    String.raw`    old "Hello\nWorld"` + "\n" + String.raw`    new "你好\n世界"`,
  );
});

it("带产品标记的源码连同编译产物一起排除", () => {
  const files = new Map([
    [RENPY_FONT_FILE, "source"],
    [RENPY_FONT_FILE + "c", "compiled"],
  ]);
  expect(generated_members(files, () => Buffer.from(RENPY_GENERATED_MARKER + "\n"))).toEqual(
    new Set(files.keys()),
  );
});

it.each([
  [RENPY_FONT_FILE, "foreign"],
  [RENPY_FONT_FILE + "c", "compiled"],
  [RENPY_FONT_FILE.toUpperCase(), RENPY_GENERATED_MARKER + "\n"],
  [(RENPY_FONT_FILE + "c").toUpperCase(), "compiled"],
])("拒绝外来、孤立或拼写冲突的资源：%s", (name, content) => {
  expect(() => generated_members(new Map([[name, name]]), () => Buffer.from(content))).toThrow(
    /Reserved|Orphaned/u,
  );
});
