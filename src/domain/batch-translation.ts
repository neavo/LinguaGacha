import type { ItemStatus } from "./item";

export type BatchTranslationOperation = "translate" | "retranslate"; // 批译动作，retranslate 会同步推进校对修订。

export type BatchTranslationScope = { kind: "all" } | { kind: "items"; item_ids: number[] }; // 独立批译入口的目标范围。

export type BatchTranslationTarget = Readonly<{ item_id: number; fp: string }>; // 清单中单条目标的身份与乐观锁指纹。

/** 工作区只传入筛选时的目标语言、条目身份和指纹，文件路径留在本机。 */
export type BatchTranslationTargetSnapshot = Readonly<{
  target_language: string;
  items: readonly BatchTranslationTarget[];
}>;

/** Agent 批译至少按状态选择全工程，或按带指纹的清单限定范围（可与状态取交集）。 */
export type BatchTranslationSelection =
  | Readonly<{ targets: BatchTranslationTargetSnapshot; item_statuses?: readonly ItemStatus[] }>
  | Readonly<{ targets?: undefined; item_statuses: readonly ItemStatus[] }>;

/** 独立入口启动命令：重译必须显式指定条目 ID，不允许全工程重译。 */
export type BatchTranslationStartCommand =
  | { operation: "translate"; scope: BatchTranslationScope }
  | { operation: "retranslate"; scope: Extract<BatchTranslationScope, { kind: "items" }> };
