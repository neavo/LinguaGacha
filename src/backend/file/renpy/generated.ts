import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const RENPY_GENERATED_MARKER = "# LinguaGacha RenPy generated v1";
export const RENPY_LANGUAGE_FILE = "game/zz_lg_language.rpy";
export const RENPY_PACKAGE_STRINGS_SCRIPT = "zz_lg_strings.rpy";
export const RENPY_PACKAGE_FONT_SCRIPT = "zz_lg_font.rpy";
export const RENPY_STRINGS_FILE = `game/${RENPY_PACKAGE_STRINGS_SCRIPT}`;
export const RENPY_FONT_FILE = `game/${RENPY_PACKAGE_FONT_SCRIPT}`;
export const RENPY_APP_FONT_REGULAR = "LGBaseFont-Regular.ttf";
export const RENPY_APP_FONT_BOLD = "LGBaseFont-Bold.ttf";
const RENPY_GENERATED_FILES = [RENPY_LANGUAGE_FILE, RENPY_STRINGS_FILE, RENPY_FONT_FILE];
const GENERATED_HEADER = Buffer.from(RENPY_GENERATED_MARKER + "\n");
const PYTHON_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  "\\": "\\\\",
  '"': '\\"',
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
});

/** 两种导出分别记住首次启动，玩家可以继续使用游戏内的语言选项。 */
export function renpy_language_script(language: string | null): string {
  const key = language === null ? "_linguagacha_base_language" : "_linguagacha_tl_language";
  const id = randomUUID();
  return (
    `${RENPY_GENERATED_MARKER}
init 999 python:
    if getattr(persistent, '${key}', None) != '${id}':
        persistent.${key} = '${id}'
        _preferences.language = ${language === null ? "None" : quote_renpy_python_string(language)}
` + (language === null ? "    config.language = None\n" : "")
  );
}

/** Ren’Py 6.99~8.6 均按 UTF-8 读取 `.rpy`，生成字符串表与脚本直接输出明文 UTF-8，仅转义控制符与行分隔符。 */
export function quote_renpy_string(text: string): string {
  let quoted = '"';
  for (const character of text) {
    const escaped = PYTHON_ESCAPES[character];
    if (escaped) {
      quoted += escaped;
      continue;
    }
    const code = character.codePointAt(0)!;
    if (code < 32 || code === 127 || code === 0x2028 || code === 0x2029)
      quoted += "\\u" + code.toString(16).padStart(4, "0");
    else quoted += character;
  }
  return quoted + '"';
}

/** `.rpy` 中 Python 表达式位置的 UTF-8 字符串字面量，加 `u` 前缀以同时兼容 Python 2 与 Python 3。 */
export function quote_renpy_python_string(text: string): string {
  return "u" + quote_renpy_string(text);
}

/** 对白词法器只识别 `\n` 与四位 Unicode 转义，补充平面字符直接写入 UTF-8。 */
export function quote_renpy_say(text: string): string {
  let quoted = '"';
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    const code = text.charCodeAt(index);
    const previous = text[index - 1];
    const repeated_space = character === " " && (previous === " " || text[index + 1] === " ");
    // 旧词法器在反转义前先替换 `\\n` 等序列。用 Unicode 转义隔开字面反斜线与后续字符。
    const legacy_escape = previous === "\\" && "nu{[%".includes(character);
    if (character === '"' || character === "\\") quoted += "\\" + character;
    else if (character === "\n") quoted += "\\n";
    else if (
      code < 32 ||
      code === 127 ||
      code === 0x2028 ||
      code === 0x2029 ||
      repeated_space ||
      legacy_escape
    )
      quoted += "\\u" + code.toString(16).padStart(4, "0");
    else quoted += character;
  }
  return quoted + '"';
}

/** 字符串表求值 Python 字面量。旧引擎自行加 `u` 前缀，生成时省略。 */
export function renpy_string_entry(old: string, text: string): string {
  return `    old ${quote_renpy_string(old)}\n    new ${quote_renpy_string(text)}`;
}

/** 归档不能激活保留资源，源码与编译产物共用固定路径。 */
export function is_generated_member(name: string): boolean {
  const lower = name.toLowerCase();
  return RENPY_GENERATED_FILES.some((file) => lower === file || lower === file + "c");
}

/** 保留名称必须带产品标记，重导入同时排除源码和其编译产物。 */
export function generated_members(
  files: ReadonlyMap<string, string | null>,
  read: (name: string) => Uint8Array,
): Set<string> {
  const excluded = new Set<string>();
  /** 归属只依赖首行，覆盖资源与语言包使用同一个标记。 */
  const has_marker = (name: string) => {
    const bytes = read(name);
    return GENERATED_HEADER.every((byte, index) => byte === bytes[index]);
  };
  // 先检查实际拼写，避免大小写变体绕过保留路径保护。
  for (const name of files.keys())
    if (is_generated_member(name))
      assert(name === name.toLowerCase(), "Reserved Ren'Py file conflict: " + name);
  for (const name of RENPY_GENERATED_FILES) {
    if (files.has(name)) {
      assert(has_marker(name), "Reserved Ren'Py file conflict: " + name);
      excluded.add(name);
      excluded.add(name + "c");
    } else
      assert(
        !files.has(name + "c"),
        "Orphaned LinguaGacha compiled resource; restore its generated source: " + name,
      );
  }
  // 语言包的镜像脚本没有固定名称。只认带产品标记的源码，并排除它对应的编译产物。
  for (const [name, file] of files)
    if (file !== null && /^game\/tl\/[^/]+\/.*\.rpym?$/u.test(name) && has_marker(name)) {
      excluded.add(name);
      excluded.add(name + "c");
      if (name.endsWith("/" + RENPY_PACKAGE_FONT_SCRIPT)) {
        const fonts = name.slice(0, -RENPY_PACKAGE_FONT_SCRIPT.length) + "fonts/";
        for (const font of [RENPY_APP_FONT_REGULAR, RENPY_APP_FONT_BOLD])
          if (files.has(fonts + font)) excluded.add(fonts + font);
      }
    }
  return excluded;
}
