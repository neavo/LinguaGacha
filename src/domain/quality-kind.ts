import { read_json_record, read_json_string } from "./json";
export const TEXT_PRESERVE_MODES = ["off", "smart", "custom"] as const; // 文本保护模式是公开 meta、页面状态和规则执行共同使用的稳定值域

export type TextPreserveMode = (typeof TEXT_PRESERVE_MODES)[number];

/** 公开规则名映射到存储、预设与设置字段；插入顺序也是规则的展示顺序。 */
export const QUALITY_RULE_MODEL = {
  glossary: {
    database_type: "glossary",
    preset_directory: "glossary",
    enabled_meta_key: "glossary_enable",
    mode_meta_key: null,
    revision_meta_key: "quality_rule_revision.glossary",
    default_preset_setting_key: "glossary_default_preset",
    preset_extension: ".json",
    default_enabled: true,
    default_mode: "off",
  },
  text_preserve: {
    database_type: "text_preserve",
    preset_directory: "text_preserve",
    enabled_meta_key: null,
    mode_meta_key: "text_preserve_mode",
    revision_meta_key: "quality_rule_revision.text_preserve",
    default_preset_setting_key: "text_preserve_default_preset",
    preset_extension: ".json",
    default_enabled: false,
    default_mode: "smart",
  },
  pre_replacement: {
    database_type: "pre_translation_replacement",
    preset_directory: "pre_translation_replacement",
    enabled_meta_key: "pre_translation_replacement_enable",
    mode_meta_key: null,
    revision_meta_key: "quality_rule_revision.pre_replacement",
    default_preset_setting_key: "pre_translation_replacement_default_preset",
    preset_extension: ".json",
    default_enabled: false,
    default_mode: "off",
  },
  post_replacement: {
    database_type: "post_translation_replacement",
    preset_directory: "post_translation_replacement",
    enabled_meta_key: "post_translation_replacement_enable",
    mode_meta_key: null,
    revision_meta_key: "quality_rule_revision.post_replacement",
    default_preset_setting_key: "post_translation_replacement_default_preset",
    preset_extension: ".json",
    default_enabled: false,
    default_mode: "off",
  },
} as const;

export type QualityRuleKind = keyof typeof QUALITY_RULE_MODEL;
type QualityRuleModel = (typeof QUALITY_RULE_MODEL)[QualityRuleKind];
export type QualityRuleDatabaseType = QualityRuleModel["database_type"];
export type QualityRulePresetDirectory = QualityRuleModel["preset_directory"];
export const QUALITY_RULE_KINDS: readonly QualityRuleKind[] = Object.keys(
  QUALITY_RULE_MODEL,
) as QualityRuleKind[];

// 文本保护模式来自 meta 和页面状态，进入规则执行前先收窄
export function is_text_preserve_mode(value: unknown): value is TextPreserveMode {
  return TEXT_PRESERVE_MODES.includes(value as TextPreserveMode);
}

// 旧配置可能保存大写模式名，归一化后再决定是否启用保护
export function normalize_text_preserve_mode(
  value: unknown,
  fallback: TextPreserveMode = "off",
): TextPreserveMode {
  const normalized_value = read_json_record(value)["value"] ?? value;
  const normalized = read_json_string(normalized_value).trim().toLowerCase();
  return is_text_preserve_mode(normalized) ? normalized : fallback;
}

/** 校验公开规则类型，供边界输入收窄。 */
export function is_quality_rule_kind(value: unknown): value is QualityRuleKind {
  return typeof value === "string" && Object.hasOwn(QUALITY_RULE_MODEL, value);
}
