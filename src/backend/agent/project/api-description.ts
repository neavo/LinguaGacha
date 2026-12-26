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
  const restricted = options?.restricted === true; // 受限子代理不暴露暂存生成接口
  const schemas: [TSchema, string][] = [
    [SOURCE_INSPECTION_SCHEMA, "ProjectSourceInspection"],
    ...(restricted
      ? []
      : ([
          [GENERATE_FILES_OPTIONS_SCHEMA, "ProjectGenerateFilesOptions"],
          [TRANSLATION_FILE_GENERATION_RESULT_SCHEMA, "ProjectTranslationFileGenerationResult"],
        ] as [TSchema, string][])),
    [TRANSLATION_OUTPUT_PATHS_SCHEMA, "ProjectTranslationOutputPaths"],
  ]; // 按运行模式筛选需渲染给模型的共享 Schema 清单
  const types = create_schema_renderer(new Map(schemas)).declarations(); // 渲染共享 Schema 的顶层类型声明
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
    "  type ItemLayoutPreviewLine = { item_id: number; file_path: string; name_src?: string; src: string };",
    "  type ItemLayoutGroup = {",
    "    group_id: number;",
    "    start_item_id: number;",
    "    end_item_id: number;",
    "    non_empty_items: number;",
    "    chars: number;",
    "    head_preview: ItemLayoutPreviewLine[];",
    "    mid_preview: ItemLayoutPreviewLine[];",
    "  };",
    "  type ItemLayoutSummary = {",
    "    total_items: number;",
    "    non_empty_items: number;",
    "    total_chars: number;",
    "    file_count: number;",
    "    top_files: Array<{ file_path: string; items: number; chars: number }>;",
    "    status_counts: Record<string, number>;",
    "    name_src_distinct: number;",
    "    top_name_src: Array<{ name: string; count: number }>;",
    "    groups: ItemLayoutGroup[];",
    "  };",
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
    "  /** 单次流式统计条目规模、文件、状态与说话人分布，并按规模自动划分为 `0..4` 个字符均衡的连续 `groups` 与头/中段紧凑预览。 */",
    "  function inspectItemLayout<Item extends { item_id: number; file_path: string; src: string; name_src?: string | null; status?: string }>(items: AsyncIterable<Item> | Iterable<Item>): Promise<ItemLayoutSummary>;",
    "}",
  ].join("\n");
}
