import type {
  ProjectChangeApplyResult,
  ProjectStage,
} from "@frontend/app/state/desktop-project-change-types";

/** 页面只消费变更身份和受影响 section，具体项目事实仍由领域 query 读取。 */
export type ProjectChangeSignal = {
  seq: number;
  sectionSeqs: Partial<Record<ProjectStage, number>>;
  reason: string;
  updated_sections: ProjectStage[];
  results: ProjectChangeApplyResult[];
};

/** 取关注分区的最新变化，页面离开后也能识别已过期的快照。 */
export function resolveProjectChangeSeqForSections(
  signal: ProjectChangeSignal,
  sections: readonly ProjectStage[],
): number {
  return Math.max(0, ...sections.map((section) => signal.sectionSeqs[section] ?? 0));
}
