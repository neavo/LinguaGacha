import { Type, type Static } from "typebox";

/** 桌面端发起翻译成果生成的请求载荷。 */
export type TranslationFileGenerationRequest = {
  project_path: string; // 发起生成时的工程身份，后端校验后才读取工程。
  expected_section_revisions: { files: number }; // 用户确认的文件集合，译文采用执行时的保存值。
  output_directory?: string; // 手动选择的父目录，缺省时由后端按应用设置确定。
};
/** Ren'Py 导出模式与字体配套选项 Schema。 */
export const RENPY_EXPORT_OPTIONS_SCHEMA = Type.Object(
  {
    mode: Type.Optional(
      Type.Union([Type.Literal("overwrite"), Type.Literal("tl")], {
        description:
          "Ren'Py 导出模式：`overwrite`（默认）直接覆写编译脚本数据，`tl` 生成独立语言包。",
      }),
    ),
    font: Type.Optional(
      Type.Union([Type.Literal("auto"), Type.Literal("none")], {
        description: "Ren'Py 字体处理：`auto`（默认）自动配套字体，`none` 不注入字体配置。",
      }),
    ),
  },
  { additionalProperties: false },
);
export type RenpyExportOptions = Static<typeof RENPY_EXPORT_OPTIONS_SCHEMA>;
/** 翻译成果生成的可选格式参数 Schema。 */
export const GENERATE_FILES_OPTIONS_SCHEMA = Type.Object(
  {
    renpy: Type.Optional(RENPY_EXPORT_OPTIONS_SCHEMA),
  },
  { additionalProperties: false },
);
export type GenerateFilesOptions = Static<typeof GENERATE_FILES_OPTIONS_SCHEMA>;

/** 离线 Ren'Py `tl` 接线清单条目的路径映射 Schema。 */
const GENERATION_REPORT_SCHEMA = Type.Object(
  {
    file_path: Type.String({ description: "对应 Ren'Py 资产的工程资产路径。" }),
    report_path: Type.String({ description: "离线 `tl` 接线与冲突清单文件的本机绝对路径。" }),
  },
  { additionalProperties: false },
);
export type GenerationReport = Static<typeof GENERATION_REPORT_SCHEMA>;

/** 翻译成果暂存生成结果的 Schema，与 `@lg/project` 模型声明共用。 */
export const TRANSLATION_FILE_GENERATION_RESULT_SCHEMA = Type.Object(
  {
    accepted: Type.Literal(true),
    output_path: Type.String({ description: "本次暂存单语产物的本机绝对路径。" }),
    bilingual_output_path: Type.String({
      description: "宿主原生双语产物的本机绝对路径；未生成原生双语时该目录不存在。",
    }),
    excluded_files: Type.Array(Type.String(), {
      description: "跳过宿主直出的资产路径（`.generic`、`.media`、`.image`），须另行完成格式写回。",
    }),
    renpy_tl_reports: Type.Optional(
      Type.Array(GENERATION_REPORT_SCHEMA, {
        description: '采用 `renpy.mode: "tl"` 时生成的接线清单列表。',
      }),
    ),
    writeback: Type.Optional(
      Type.Object(
        {
          input_path: Type.String({ description: "写回译文输入文件目录的本机绝对路径。" }),
          files: Type.Array(Type.String(), { description: "需要后续格式写回的资产路径列表。" }),
        },
        {
          additionalProperties: false,
          description: "宿主已导出的最新译文输入，供后续完成特殊格式写回与封包。",
        },
      ),
    ),
  },
  { additionalProperties: false },
);
export type TranslationFileGenerationResult = Static<
  typeof TRANSLATION_FILE_GENERATION_RESULT_SCHEMA
>;

/** 翻译成果交付目录查询结果的 Schema。 */
export const TRANSLATION_OUTPUT_PATHS_SCHEMA = Type.Object(
  {
    manual: Type.Boolean({
      description: "未传父目录且应用设置为手动选择输出目录时为 `true`，交付前须先向用户确认。",
    }),
    translated_path: Type.String({ description: "单语成果的默认或计算交付目录绝对路径。" }),
    bilingual_path: Type.String({
      description: "双语成果的交付目录绝对路径；无双语产物时不创建该目录。",
    }),
  },
  { additionalProperties: false },
);
export type TranslationOutputPaths = Static<typeof TRANSLATION_OUTPUT_PATHS_SCHEMA>;
