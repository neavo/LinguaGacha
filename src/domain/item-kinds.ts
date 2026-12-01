// 条目状态
export const ITEM_STATUSES = [
  "NONE",
  "PROCESSED",
  "EXCLUDED",
  "RULE_SKIPPED",
  "LANGUAGE_SKIPPED",
] as const;

/** GUI 与 Agent 提交人工状态。其余状态由工程写入或任务维护。 */
export const ITEM_MANUAL_STATUSES = ["NONE", "PROCESSED", "EXCLUDED"] as const;

// 文件的类型
export const ITEM_FILE_TYPES = [
  "NONE",
  "MD_V2",
  "TXT",
  "SRT",
  "ASS",
  "VTT",
  "LRC",
  "EPUB",
  "WOLFRPG",
  "RENPY_RPY",
  "RENPY",
  "RPGMAKER_MV_MZ",
  "RPGMAKER_RGSS",
  "GODOT",
  "TYRANO",
  "KVJSON",
  "MESSAGEJSON",
  "GENERIC",
  "MEDIA",
  "IMAGE",
] as const;

export type ItemManualStatus = (typeof ITEM_MANUAL_STATUSES)[number];
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export type ItemFileType = (typeof ITEM_FILE_TYPES)[number];
const ITEM_STATUS_SET = new Set<ItemStatus>(ITEM_STATUSES);
const ITEM_MANUAL_STATUS_SET = new Set<ItemManualStatus>(ITEM_MANUAL_STATUSES);
const ITEM_FILE_TYPE_SET = new Set<ItemFileType>(ITEM_FILE_TYPES);

/** 历史条目中的未知状态按未处理条目继续。 */
export function normalize_item_status(value: unknown): ItemStatus {
  return is_item_status(value) ? value : "NONE";
}

/**
 * 未知文件格式折叠为 NONE，由调用点决定是否继续处理该 item
 */
export function normalize_item_file_type(value: unknown): ItemFileType {
  return is_item_file_type(value) ? value : "NONE";
}

// item 状态从数据库、API 和任务进度多处流入，先判定再统计
export function is_item_status(value: unknown): value is ItemStatus {
  return ITEM_STATUS_SET.has(value as ItemStatus);
}

/** 判断外部人工更新是否使用项目允许的状态意图。 */
export function is_item_manual_status(value: unknown): value is ItemManualStatus {
  return ITEM_MANUAL_STATUS_SET.has(value as ItemManualStatus);
}

// 文件格式只表示解析来源，不能用它替代文本规则语义
export function is_item_file_type(value: unknown): value is ItemFileType {
  return ITEM_FILE_TYPE_SET.has(value as ItemFileType);
}

/** 这些资产仍需要 Agent 完成目标格式处理。 */
export function requires_agent_generation(file_type: string): boolean {
  return file_type === "GENERIC" || file_type === "MEDIA" || file_type === "IMAGE";
}
