import { Type, type Static } from "typebox";

/** 这些资产仍需要 Agent 完成目标格式处理。 */
export function requires_agent_generation(file_type: string): boolean {
  return file_type === "GENERIC" || file_type === "MEDIA" || file_type === "IMAGE";
}

export type TranslationFileGenerationRequest = {
  project_path: string; // 发起生成时的工程身份，后端校验后才读取工程。
  expected_section_revisions: { files: number }; // 用户确认的文件集合，译文采用执行时的保存值。
  output_directory?: string; // 手动选择的父目录，缺省时由后端按应用设置确定。
};
export const RENPY_EXPORT_OPTIONS_SCHEMA = Type.Object(
  {
    mode: Type.Optional(Type.Union([Type.Literal("overwrite"), Type.Literal("tl")])),
    font: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("none")])),
  },
  { additionalProperties: false },
);
export type RenpyExportOptions = Static<typeof RENPY_EXPORT_OPTIONS_SCHEMA>;
export const GENERATE_FILES_OPTIONS_SCHEMA = Type.Object(
  {
    renpy: Type.Optional(RENPY_EXPORT_OPTIONS_SCHEMA),
  },
  { additionalProperties: false },
);
export type GenerateFilesOptions = Static<typeof GENERATE_FILES_OPTIONS_SCHEMA>;

const GENERATION_REPORT_SCHEMA = Type.Object(
  { file_path: Type.String(), report_path: Type.String() },
  { additionalProperties: false },
);
export type GenerationReport = Static<typeof GENERATION_REPORT_SCHEMA>;

export const TRANSLATION_FILE_GENERATION_RESULT_SCHEMA = Type.Object(
  {
    accepted: Type.Literal(true),
    output_path: Type.String(),
    bilingual_output_path: Type.String(), // 双语成果的目标位置，未生成双语时目录不存在。
    excluded_files: Type.Array(Type.String()),
    renpy_tl_reports: Type.Optional(Type.Array(GENERATION_REPORT_SCHEMA)),
    writeback: Type.Optional(
      Type.Object(
        { input_path: Type.String(), files: Type.Array(Type.String()) },
        { additionalProperties: false },
      ),
    ), // 已提供输入，仍需 Agent 完成目标格式处理。
  },
  { additionalProperties: false },
);
export type TranslationFileGenerationResult = Static<
  typeof TRANSLATION_FILE_GENERATION_RESULT_SCHEMA
>;

export const TRANSLATION_OUTPUT_PATHS_SCHEMA = Type.Object(
  {
    manual: Type.Boolean(), // 未传父目录且应用要求手动选择，调用方须先询问。
    translated_path: Type.String(),
    bilingual_path: Type.String(),
  },
  { additionalProperties: false },
);
export type TranslationOutputPaths = Static<typeof TRANSLATION_OUTPUT_PATHS_SCHEMA>;
