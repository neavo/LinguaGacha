import type { CodeHighlighterPlugin, HighlightResult } from "streamdown";
import { createBundledHighlighter } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

const languages = {
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  csv: () => import("shiki/langs/csv.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  regex: () => import("shiki/langs/regex.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  gdscript: () => import("shiki/langs/gdscript.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
};
type Language = keyof typeof languages;
const aliases: Record<string, Language> = {
  js: "javascript",
  ts: "typescript",
  sh: "shellscript",
  bash: "shellscript",
  py: "python",
  renpy: "python",
  rb: "ruby",
  cs: "csharp",
  yml: "yaml",
  md: "markdown",
  ps1: "powershell",
  rs: "rust",
};
const themes = {
  "github-light": () => import("shiki/themes/github-light.mjs"),
  "github-dark": () => import("shiki/themes/github-dark.mjs"),
};
const createHighlighter = createBundledHighlighter({
  langs: languages,
  themes,
  engine: () => createJavaScriptRegexEngine({ forgiving: true }),
});
let instance: ReturnType<typeof createHighlighter> | undefined;
const completed = new Map<string, HighlightResult>();
const MAX_CACHED_BLOCKS = 64; // 已完成的消息滚出视口后仍可复用高亮。

type Highlighter = Awaited<ReturnType<typeof createHighlighter>>;
type Tokens = ReturnType<Highlighter["codeToTokens"]>;
type Prefix = { text: string; rows: Tokens["tokens"]; state: Tokens["grammarState"] };
const streaming = new Map<Language, Prefix>(); // 各语言只保留最近一个代码块的完整行。
const colors = { light: "github-light", dark: "github-dark" } as const;

/** 只复用完整行的语法状态，尾行随流式增量重新分词。 */
function highlight_block(
  highlighter: Highlighter,
  lang: Language,
  source: string,
  incomplete: boolean,
): Tokens {
  const previous = streaming.get(lang);
  const prefix = previous && source.startsWith(previous.text) ? previous : undefined;
  let start = prefix?.text.length ?? 0;
  let rows = prefix?.rows ?? [];
  let state = prefix?.state;
  // Shiki 返回切片内偏移，合并前还原为整个代码块的 UTF-16 偏移。
  function tokenize(text: string): Tokens {
    const result = highlighter.codeToTokens(text, {
      lang,
      themes: colors,
      ...(state && { grammarState: state }),
    });
    for (const row of result.tokens) for (const token of row) token.offset += start;
    return result;
  }
  if (incomplete) {
    const end = source.lastIndexOf("\n") + 1;
    if (end > start) {
      const part = tokenize(source.slice(start, end));
      rows = rows.concat(part.tokens.slice(0, -1));
      state = part.grammarState;
      start = end;
      streaming.set(lang, { text: source.slice(0, end), rows, state });
    }
  } else if (prefix) streaming.delete(lang);
  const tail = tokenize(source.slice(start));
  return { ...tail, tokens: rows.concat(tail.tokens) };
}

function resolve_language(input: string): Language | undefined {
  const id = input.trim().toLowerCase();
  return Object.hasOwn(languages, id)
    ? (id as Language)
    : Object.hasOwn(aliases, id)
      ? aliases[id]
      : undefined;
}

/** Streamdown 先同步查询缓存，首次请求用回调交付按需加载的语法结果。 */
export const code: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",
  getThemes: () => ["github-light", "github-dark"],
  getSupportedLanguages: () => [...Object.keys(languages), ...Object.keys(aliases)],
  supportsLanguage: (language) => resolve_language(language) !== undefined,
  highlight({ code: source, language, isIncomplete }, callback) {
    const lang = resolve_language(language);
    if (!lang) return null;
    const key = lang + "\0" + source;
    const cached = completed.get(key);
    if (cached) {
      completed.delete(key);
      completed.set(key, cached);
      return cached;
    }
    if (callback) {
      instance ??= createHighlighter({ langs: [], themes: ["github-light", "github-dark"] });
      void instance
        .then(async (highlighter) => {
          await highlighter.loadLanguage(lang);
          const result = highlight_block(highlighter, lang, source, Boolean(isIncomplete));
          if (!isIncomplete) {
            completed.set(key, result);
            if (completed.size > MAX_CACHED_BLOCKS)
              completed.delete(completed.keys().next().value!);
          }
          callback(result);
        })
        .catch((error: unknown) => {
          console.error("Code highlighting failed", error);
        });
    }
    return null;
  },
};
