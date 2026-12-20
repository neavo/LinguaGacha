import type { ItemStatus } from "./item";

export type BatchTranslationOperation = "translate" | "retranslate";

export type BatchTranslationScope = { kind: "all" } | { kind: "items"; item_ids: number[] };

export type BatchTranslationTarget = Readonly<{ item_id: number; fp: string }>;

/** 工作区只传入筛选时的目标语言、条目身份和指纹，文件路径留在本机。 */
export type BatchTranslationTargetSnapshot = Readonly<{
  target_language: string;
  items: readonly BatchTranslationTarget[];
}>;

/** 直接指定的 ID 按运行时事实选取，清单还需核对筛选时的快照。 */
export type BatchTranslationSelection = Readonly<{
  item_ids?: readonly number[];
  targets?: BatchTranslationTargetSnapshot;
  item_statuses?: readonly ItemStatus[];
}>;

export type BatchTranslationStartCommand =
  | { operation: "translate"; scope: BatchTranslationScope }
  | { operation: "retranslate"; scope: Extract<BatchTranslationScope, { kind: "items" }> };
