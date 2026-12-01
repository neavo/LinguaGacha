import { read_json_record } from "@domain/json";
import {
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  read_project_language_settings,
  type ProjectLanguageSettings,
} from "@domain/project-settings";

export const PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY = "lg-project-create-languages"; // 新建偏好独立于 `.lg` 项目语言。

/** 按字段恢复上次确认值，读取时保留存储原文。 */
export function read_project_language_preference(): ProjectLanguageSettings {
  try {
    const raw = window.localStorage.getItem(PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY);
    if (raw === null) return DEFAULT_PROJECT_LANGUAGE_SETTINGS;
    const { source_language, target_language } = read_json_record(JSON.parse(raw));
    return read_project_language_settings({ source_language, target_language });
  } catch {
    // 辅助偏好丢失可接受，存储或解析失败时使用默认语言。
    return DEFAULT_PROJECT_LANGUAGE_SETTINGS;
  }
}

/** 记住用户确认的语言组合，供下一次新建工程使用。 */
export function save_project_language_preference({
  source_language,
  target_language,
}: ProjectLanguageSettings): void {
  try {
    window.localStorage.setItem(
      PROJECT_LANGUAGE_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ source_language, target_language }),
    );
  } catch {
    // 辅助偏好丢失可接受，本机存储不可用时仍可完成本次语言确认。
  }
}
