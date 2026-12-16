import { read_json_record, read_json_string } from "./json";
import { TRANSLATION_PROMPT } from "./translation-prompt";
export * from "./translation-prompt";
import { Type, type Static } from "typebox";
import { PROJECT_REVISION_SCHEMA, read_project_revision } from "./project-revision";

/** 翻译提示词公开切片的校验与渲染 Schema。 */
export const TRANSLATION_PROMPT_SLICE_SCHEMA = Type.Object({
  text: Type.Union([Type.String(), Type.Null()], {
    description: "用户覆盖正文。`null` 使用当前内置模板，空字符串表示显式空正文。",
  }),
  enabled: Type.Boolean(), // 是否采用自定义翻译提示词。
  revision: PROJECT_REVISION_SCHEMA, // 工程提示词内容与启用态的修订号。
});
export type TranslationPromptSlice = Static<typeof TRANSLATION_PROMPT_SLICE_SCHEMA>;
/** 未启用自定义提示词时的默认空切片。 */
const EMPTY_TRANSLATION_PROMPT_SLICE: Readonly<TranslationPromptSlice> = Object.freeze({
  text: null,
  enabled: false,
  revision: 0,
});
/** 从公开切片读取正文、启用态与 revision。 */
export function normalize_translation_prompt_slice(value: unknown): TranslationPromptSlice {
  const record = read_json_record(value);
  return {
    text: record["text"] == null ? null : read_json_string(record["text"]),
    enabled: Boolean(record["enabled"] ?? EMPTY_TRANSLATION_PROMPT_SLICE.enabled),
    revision: read_project_revision(record["revision"]),
  };
}

/** 工程全部提示词切片集合 Schema。 */
const PROJECT_PROMPTS_SCHEMA = Type.Object({
  [TRANSLATION_PROMPT.store_key]: TRANSLATION_PROMPT_SLICE_SCHEMA,
});
export type ProjectPrompts = Static<typeof PROJECT_PROMPTS_SCHEMA>;
/** 空会话与无工程快照使用同一完整提示词结构。 */
export function create_empty_project_prompts(): ProjectPrompts {
  return { translation: { ...EMPTY_TRANSLATION_PROMPT_SLICE } };
}
