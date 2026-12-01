import type { AgentPendingWriteSummary } from "@shared/agent";
import type { LocaleKey } from "@shared/i18n";
/** 摘要沿业务数据顺序展示，零变化类别不进入用户决定。 */
export const SUMMARY_FIELDS = [
  ["files", "agent_page.approval.summary.files"],
  ["items", "agent_page.approval.summary.items"],
  ["glossary", "agent_page.approval.summary.glossary"],
  ["textPreserve", "agent_page.approval.summary.text_preserve"],
  ["preReplacement", "agent_page.approval.summary.pre_replacement"],
  ["postReplacement", "agent_page.approval.summary.post_replacement"],
  ["knowledge", "agent_page.approval.summary.knowledge"],
  ["prompts", "agent_page.approval.summary.prompts"],
] as const satisfies readonly (readonly [keyof AgentPendingWriteSummary, LocaleKey])[];
