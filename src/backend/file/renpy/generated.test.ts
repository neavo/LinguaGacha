import { expect, it } from "vitest";
import {
  generated_members,
  quote_renpy_say,
  RENPY_FONT_FILE,
  RENPY_GENERATED_MARKER,
} from "./generated";

it("对白词法器可还原连续空格、补充平面字符和反斜线后的字面转义", () => {
  expect(quote_renpy_say('  中文🙂\\n\n\0"')).toBe(
    String.raw`"\u0020\u0020中文🙂\\\u006e\u000a\u0000\""`,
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
