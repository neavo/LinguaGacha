import type { AgentSubagentPersonaId } from "@shared/agent-subagent";
import type { LocaleKey } from "@shared/i18n";

/** 角色身份统一映射到界面词典键，供工作区侧栏与主对话工具块共用。 */
export const SUBAGENT_PERSONA_LABEL_KEYS: Readonly<Record<AgentSubagentPersonaId, LocaleKey>> =
  Object.freeze({
    yuzu: "agent_page.subagent.personas.yuzu",
    serena: "agent_page.subagent.personas.serena",
    rin: "agent_page.subagent.personas.rin",
    ruri: "agent_page.subagent.personas.ruri",
  });
