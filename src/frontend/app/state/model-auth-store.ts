import { useSyncExternalStore } from "react";
import type { AntigravityAuthSnapshot, ChatGPTAuthSnapshot } from "@shared/model-auth";

/** 每种登录方式分别保存快照和订阅者。 */
function auth_store<T extends { instance_id: string; revision: number }>() {
  let snapshot: T | null = null;
  const listeners = new Set<() => void>();

  /** HTTP 回包与 SSE 使用同一账户及授权摘要，迟到回包不能覆盖新结果。 */
  function apply(next: T): boolean {
    if (snapshot?.instance_id === next.instance_id && snapshot.revision > next.revision)
      return false;
    snapshot = next;
    for (const listener of listeners) listener();
    return true;
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  /** 同一状态仓库共用稳定的订阅入口，页面重绘时无需重新订阅。 */
  function useSnapshot(): T | null {
    return useSyncExternalStore(subscribe, () => snapshot);
  }
  return { apply, useSnapshot };
}
export const { apply: apply_model_auth_snapshot, useSnapshot: useModelAuthSnapshot } =
  auth_store<ChatGPTAuthSnapshot>();
export const { apply: apply_antigravity_auth_snapshot, useSnapshot: useAntigravityAuthSnapshot } =
  auth_store<AntigravityAuthSnapshot>();
