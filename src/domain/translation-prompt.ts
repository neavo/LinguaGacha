import type { TranslationPromptLanguage } from "./app-language";
/** 翻译提示词资源与持久化槽位的唯一描述。 */
export const TRANSLATION_PROMPT = Object.freeze({
  database_type: "translation_prompt", // 正文在 `rules` 表中的存储类型。
  directory_name: "translation_prompt", // 提示词预设目录名。
  enabled_meta_key: "translation_prompt_enable", // 工程启用态的 meta 键。
  revision_meta_key: "quality_prompt_revision.translation", // 工程提示词修订的 meta 键。
  default_preset_setting_key: "translation_custom_prompt_default_preset", // 默认预设引用的应用设置键。
  store_key: "translation", // 公开提示词切片标识。
  preset_extension: ".txt", // 提示词预设文件扩展名。
  default_preset_files: Object.freeze({
    zh: "中文.txt",
    en: "English.txt",
  } as const satisfies Record<TranslationPromptLanguage, string>), // 默认正文直接复用内置预设。
} as const);
export type PromptKind = typeof TRANSLATION_PROMPT.store_key;
export const PROMPT_KINDS = [TRANSLATION_PROMPT.store_key] as const;
