import { SOURCE_INSPECTION_SCHEMA } from "../../../shared/project-file-changes";
import {
  GENERATE_FILES_OPTIONS_SCHEMA,
  TRANSLATION_FILE_GENERATION_RESULT_SCHEMA,
  TRANSLATION_OUTPUT_PATHS_SCHEMA,
} from "../../../shared/translation-generation";
import { create_schema_renderer } from "../workspace/schema-description";
import type { TSchema } from "typebox";

/** `@lg/project` 的运行时选项与结果 Schema 与模型声明共用同一结构。 */
export function format_project_typescript_api(options?: { restricted?: boolean }): string {
  const restricted = options?.restricted === true;
  const schemas: [TSchema, string][] = [
    [SOURCE_INSPECTION_SCHEMA, "ProjectSourceInspection"],
    ...(restricted
      ? []
      : ([
          [GENERATE_FILES_OPTIONS_SCHEMA, "ProjectGenerateFilesOptions"],
          [TRANSLATION_FILE_GENERATION_RESULT_SCHEMA, "ProjectTranslationFileGenerationResult"],
        ] as [TSchema, string][])),
    [TRANSLATION_OUTPUT_PATHS_SCHEMA, "ProjectTranslationOutputPaths"],
  ];
  const types = create_schema_renderer(new Map(schemas)).declarations();
  return [
    types,
    "declare module '@lg/project' {",
    "  type SourceInspection = ProjectSourceInspection;",
    ...(restricted
      ? []
      : [
          "  type GenerateFilesOptions = ProjectGenerateFilesOptions;",
          "  type TranslationFileGenerationResult = ProjectTranslationFileGenerationResult;",
        ]),
    "  type TranslationOutputPaths = ProjectTranslationOutputPaths;",
    "  function inspectSources(source_paths: string[]): Promise<SourceInspection[]>;",
    "  /** 计算交付目录；传入 `directory` 时须为本机绝对路径。 */",
    "  function getOutputPaths(directory?: string): Promise<TranslationOutputPaths>;",
    ...(restricted
      ? []
      : [
          "  /** 基于已提交译文生成暂存产物至 `work/`。 */",
          "  function generateFiles(options?: GenerateFilesOptions): Promise<TranslationFileGenerationResult>;",
        ]),
    "  /** `items` 传入按文件连续且自然排列的条目数组或异步流，返回目标及同文件前后各 2 条非空原文（去重保序）。 */",
    "  function queryItemContexts<Item extends { item_id: number; file_path: string; src: string }>(items: AsyncIterable<Item> | Iterable<Item>, item_ids: readonly number[]): Promise<{ contexts: Array<{ target_item_id: number; item_ids: number[] }>; items: Item[]; missing_item_ids: number[] }>;",
    "}",
  ].join("\n");
}
