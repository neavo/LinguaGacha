import type { JSX } from "react";
import type { AgentSubagentPersonaId } from "@shared/agent-subagent";
import { resolve_subagent_avatar_url } from "./subagent-persona-meta";
import "./subagent-persona.css";

/** 子代理头像纯装饰呈现，文字身份由相邻角色名表达。 */
export function AgentSubagentAvatar(props: {
  persona: AgentSubagentPersonaId;
  size?: "sm" | "md" | "lg";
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
