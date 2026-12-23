import type { AgentSubagentPersonaId } from "@shared/agent-subagent";
import type { LocaleKey } from "@shared/i18n";

/** 角色身份统一映射到界面词典键，供工作区侧栏、主对话工具块与只读视图共用。 */
export const SUBAGENT_PERSONA_LABEL_KEYS: Readonly<Record<AgentSubagentPersonaId, LocaleKey>> =
  Object.freeze({
    yuzu: "agent_page.subagent.personas.yuzu",
    serena: "agent_page.subagent.personas.serena",
    rin: "agent_page.subagent.personas.rin",
    ruri: "agent_page.subagent.personas.ruri",
  });

/** 按当前文档基准路径解析 `public/subagents/<persona>.webp`，兼容开发服、ASAR 与测试环境。 */
export function resolve_subagent_avatar_url(persona: AgentSubagentPersonaId): string {
  return new URL(`subagents/${persona}.webp`, document.baseURI).href;
}
