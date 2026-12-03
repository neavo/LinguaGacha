import type { PublicWorkspaceResource } from "./protocol";
import { AGENT_WORKSPACE_CONTRACT, type AgentWorkspaceRuntimeContract } from "../contract";
import type { bind_emit_image } from "../../tools/emit-image";
import type { bind_doing } from "../../tools/doing";

export type AgentWorkspaceRuntimeApi = Readonly<{
  contract: AgentWorkspaceRuntimeContract;
  userSkillDirectory: string; // 应用级可写技能根，独立于工程快照
  fontsDirectory: string; // 应用随附字体，只读
  modelsDirectory: string; // 多个工程复用的持久模型目录。
  // 手动归还仅用于已完成收尾的资源，其余由宿主随进程树回收。
  acquireResource: (resource: PublicWorkspaceResource) => Promise<() => Promise<void>>;
  emitImage: ReturnType<typeof bind_emit_image>;
  setDoing: ReturnType<typeof bind_doing>;
}>;

/** 装配已初始化的公开能力，冻结 `ws` 外壳以保护绑定关系。 */
export function create_agent_workspace_runtime_api(
  members: Omit<AgentWorkspaceRuntimeApi, "contract">,
): AgentWorkspaceRuntimeApi {
  return Object.freeze({ ...members, contract: AGENT_WORKSPACE_CONTRACT });
}
