import { useAgentApi } from "@frontend/app/session/agent/agent-chat-context";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import { useProjectChangeSignal } from "@frontend/app/state/use-desktop-state";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import type { AgentFileCandidate, AgentFilesResponse } from "@shared/agent-reference";

const no_chat = () => null;
const subscribe_empty = () => () => {};
const IDLE_STATE: { files: AgentFileCandidate[]; status: "idle" } = { files: [], status: "idle" };
const LOADING_STATE: { files: AgentFileCandidate[]; status: "loading" } = {
  files: [],
  status: "loading",
};

/** 菜单查询只持有展示数据；会话、草稿上传与项目变更继续由各自拥有者管理。 */
export function useAgentMentionFiles(open: boolean, uploads_pending: boolean) {
  const { get: api_get } = useAgentApi();
  const store = useContext(AgentChatStoreContext);
  const project_change = useProjectChangeSignal();
  const change = resolveProjectChangeSeqForSections(project_change, ["files", "items"]);
  const chat_id = useSyncExternalStore(
    store?.subscribe_controls ?? subscribe_empty,
    store?.get_chat_id ?? no_chat,
  );
  const request_key =
    open && store !== null && chat_id !== null
      ? `${chat_id}:${String(uploads_pending)}:${String(change)}`
      : null;
  const [settled, set_settled] = useState<{
    key: string;
    files: AgentFileCandidate[];
    status: "ready" | "error";
  } | null>(null);
  // 菜单关闭或无会话时清空已结算结果，使同条件重开时重新进入 loading。
  if (request_key === null && settled !== null) {
    set_settled(null);
  }
  useEffect(() => {
    if (request_key === null || store === null || chat_id === null) return;
    let active = true; // 关闭菜单或切换会话后，旧请求只完成自身等待。
    void api_get<AgentFilesResponse>("/api/agent/files")
      .then((result) => {
        if (active && result.chatId === chat_id && store.get_chat_id() === chat_id) {
          set_settled({ key: request_key, files: result.files, status: "ready" });
        }
      })
      .catch(() => {
        if (active) set_settled({ key: request_key, files: [], status: "error" });
      });
    return () => {
      active = false;
    };
  }, [api_get, chat_id, request_key, store]);
  if (request_key === null) return IDLE_STATE;
  if (settled !== null && settled.key === request_key) {
    return { files: settled.files, status: settled.status };
  }
  return LOADING_STATE;
}
