import type { TextReplacementEntry } from "../../domain/quality";
import { normalizeLiteralText } from "./literal-matcher";
import {
  compile_text_pattern,
  replace_text_pattern,
  type CompiledTextPattern,
  type TextReplacementSyntax,
} from "./text-pattern";

type CompiledTextReplacement = {
  readonly pattern: CompiledTextPattern;
  readonly replacement_text: string;
  readonly replacement_syntax: TextReplacementSyntax;
};

export type CompiledTextReplacements = readonly CompiledTextReplacement[];

/** 字面量按原文替换，正则允许反斜杠捕获组语法；所有规则按列表顺序执行。 */
export function compile_text_replacements(
  entries: readonly TextReplacementEntry[],
): CompiledTextReplacements {
  return entries.map((entry) => {
    const pattern = compile_text_pattern({
      source_text: entry.src,
      mode: entry.regex ? "regex" : "literal",
      case_sensitive: entry.case_sensitive,
      global: true,
      trim: false,
    });
    if (pattern === null) throw new TypeError("Replacement rule src must not be empty.");
    return {
      pattern,
      replacement_text: entry.dst,
      replacement_syntax: entry.regex ? "backslash" : "literal",
    };
  });
}

/**
 * 按规则顺序执行替换；字面量规则复用当前文本的规范化缓存快速跳过未命中项，文本改写后立即失效缓存。
 */
export function apply_text_replacements(text: string, compiled: CompiledTextReplacements): string {
  let result = text;
  let normalized_sensitive: string | null = null; // 当前 `result` 的 `case_sensitive=true` 规范化缓存
  let normalized_insensitive: string | null = null; // 当前 `result` 的 `case_sensitive=false` 规范化缓存

  for (const rule of compiled) {
    if (rule.pattern.kind === "literal") {
      const normalized = rule.pattern.case_sensitive
        ? (normalized_sensitive ??= normalizeLiteralText(result, true))
        : (normalized_insensitive ??= normalizeLiteralText(result, false));
      if (!normalized.includes(rule.pattern.normalized_source)) continue;
    }

    const next = replace_text_pattern({
      text: result,
      pattern: rule.pattern,
      replacement_text: rule.replacement_text,
      replacement_syntax: rule.replacement_syntax,
    }).text;
    if (next !== result) {
      result = next;
      normalized_sensitive = null;
      normalized_insensitive = null;
    }
  }
  return result;
}
