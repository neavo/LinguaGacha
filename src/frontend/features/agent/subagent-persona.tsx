import type { JSX } from "react";
import type { AgentSubagentPersonaId } from "@shared/agent-subagent";
import "./subagent-persona.css";

/** 按当前文档基准路径解析 `public/subagents/<persona>.webp`，兼容开发服、ASAR 与测试环境。 */
function resolve_subagent_avatar_url(persona: AgentSubagentPersonaId): string {
  return new URL(`subagents/${persona}.webp`, document.baseURI).href;
}

/** 子代理头像纯装饰呈现，文字身份由相邻角色名表达。 */
export function AgentSubagentAvatar(props: {
  persona: AgentSubagentPersonaId;
  size?: "sm" | "md";
}): JSX.Element {
  const size = props.size ?? "md";
  return (
    <img
      src={resolve_subagent_avatar_url(props.persona)}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={`subagent-avatar subagent-avatar--${size}`}
    />
  );
}
