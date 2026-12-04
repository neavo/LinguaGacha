import { useAgentApi } from "@frontend/app/session/agent/agent-chat-context";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AgentChatStoreContext } from "@frontend/app/session/agent/agent-chat-context";
import { useProjectChangeSignal } from "@frontend/app/state/use-desktop-state";
import { resolveProjectChangeSeqForSections } from "@frontend/app/state/project-change-signal";
import type { AgentFileCandidate, AgentFilesResponse } from "@shared/agent-reference";

const no_chat = () => null;
const subscribe_empty = () => () => {};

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
  const [state, set_state] = useState<{
    files: AgentFileCandidate[];
    status: "idle" | "loading" | "ready" | "error";
  }>({ files: [], status: "idle" });
  useEffect(() => {
    if (!open || store === null || chat_id === null) {
      set_state({ files: [], status: "idle" });
      return;
    }
    let active = true; // 关闭菜单或切换会话后，旧请求只完成自身等待。
    set_state({ files: [], status: "loading" });
    void api_get<AgentFilesResponse>("/api/agent/files")
      .then((result) => {
        if (active && result.chatId === chat_id && store.get_chat_id() === chat_id)
          set_state({ files: result.files, status: "ready" });
      })
      .catch(() => {
        if (active) set_state({ files: [], status: "error" });
      });
    return () => {
      active = false;
    };
  }, [api_get, open, chat_id, store, uploads_pending, change]);
  return state;
}
