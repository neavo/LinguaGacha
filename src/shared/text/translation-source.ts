import { type TextPreserveAnalysis, type TextPreserveRule } from "./text-preserve-rules";
import { apply_text_replacements, type CompiledTextReplacements } from "./text-replacement-rules";
import {
  project_text_resource_references,
  transform_projected_text_resource_references,
  type TextResourceReferenceProjection,
  type TextResourceReferenceMapping,
} from "./text-resource-reference";

export type PreparedTranslationSourceLine = {
  prepared_text: string; // 校对按原行号读取完整行，保留行直接保存原文。
  preserve_analysis: TextPreserveAnalysis; // 校对复用 `prepared_text` 对应阶段的保护段裁决。
} & (
  | { state: "preserved" }
  | {
      state: "translatable";
      restoration_text: string; // 译前替换之前的正文，用于恢复源文形式。
      replaced_text: string; // 剥离原行首尾空白后执行译前替换，结果直接发给模型。
      leading_whitespace: string;
      trailing_whitespace: string;
    }
);

export type PreparedTranslationSource = {
  body: TextResourceReferenceProjection; // 原始正文的资源映射，覆盖每行准备及译后恢复。
  name: TextResourceReferenceProjection | null; // 可见姓名按整段投影，不执行正文替换。
  prepared_lines: PreparedTranslationSourceLine[];
  samples: string[]; // 汇总去重后的请求样例，逐行结果只保存保护分析。
};

/** 资源在源文分行和替换前隔离，翻译与校对共用准备结果。 */
export function prepare_translation_source(args: {
  src: string;
  name_src: string | null;
  text_type: string;
  preserve_rule: TextPreserveRule;
  pre_replacements: CompiledTextReplacements | null;
  start_ordinal: number;
}): PreparedTranslationSource {
  const name =
    args.name_src === null
      ? null
      : project_text_resource_references(args.name_src, args.start_ordinal);
  const body = project_text_resource_references(
    args.src.replace(/\r\n|\r/gu, "\n"),
    name?.next_ordinal ?? args.start_ordinal,
  );
  const prepared_lines = body.text.split("\n").map((raw_text) =>
    prepare_translation_source_line({
      raw_text,
      preserve_rule: args.preserve_rule,
      pre_replacements: args.pre_replacements,
      reference_mappings: body.mappings,
    }),
  );
  const samples = name === null ? [] : args.preserve_rule.collect(name.text);
  for (const line of prepared_lines) {
    if (line.state !== "translatable") continue;
    samples.push(...line.preserve_analysis.segments);
    // 按实际发送行顺序提供保护样例，Markdown 正文需要附带格式说明。
    if (args.text_type.toUpperCase() === "MD") {
      samples.push("Markdown Code");
    }
  }
  return {
    body,
    name,
    prepared_lines,
    samples: [...new Set(samples.filter((value) => value.trim() !== ""))],
  };
}

/** 按翻译入口的既定顺序准备单行，并同时生成校对使用的源文投影。 */
function prepare_translation_source_line(args: {
  raw_text: string;
  preserve_rule: TextPreserveRule;
  pre_replacements: CompiledTextReplacements | null;
  reference_mappings: readonly TextResourceReferenceMapping[];
}): PreparedTranslationSourceLine {
  /** 保留行按原文校对，不能沿用去除首尾空白后的分析。 */
  const preserved = (analysis: TextPreserveAnalysis): PreparedTranslationSourceLine => {
    const preserve_analysis =
      analysis.text === args.raw_text ? analysis : args.preserve_rule.analyze(args.raw_text);
    return {
      state: "preserved",
      prepared_text: args.raw_text,
      preserve_analysis,
    };
  };

  const reference_mappings = args.reference_mappings;
  let text = args.raw_text;
  if (text.trim() === "") return preserved(args.preserve_rule.analyze(args.raw_text));

  const leading_whitespace = text.match(/^\s*/u)?.[0] ?? "";
  const trailing_whitespace = text.match(/\s*$/u)?.[0] ?? "";
  text = text.slice(leading_whitespace.length, text.length - trailing_whitespace.length);

  const trimmed_analysis = args.preserve_rule.analyze(text);
  if (trimmed_analysis.unpreserved_text.trim() === "") {
    return preserved(trimmed_analysis);
  }

  const pre_replacements = args.pre_replacements;
  const replaced_text =
    pre_replacements === null
      ? text
      : transform_projected_text_resource_references(text, reference_mappings, (value) =>
          apply_text_replacements(value, pre_replacements),
        );
  const prepared_text = `${leading_whitespace}${replaced_text}${trailing_whitespace}`;
  const preserve_analysis =
    prepared_text === trimmed_analysis.text
      ? trimmed_analysis
      : args.preserve_rule.analyze(prepared_text);
  return {
    state: "translatable",
    restoration_text: text,
    replaced_text,
    prepared_text,
    preserve_analysis,
    leading_whitespace,
    trailing_whitespace,
  };
}
