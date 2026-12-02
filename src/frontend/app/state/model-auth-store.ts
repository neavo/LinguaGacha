import { useSyncExternalStore } from "react";
import { is_json_record } from "@domain/json";
import type { AntigravityAuthSnapshot, ChatGPTAuthSnapshot } from "@shared/model-auth";

function skip_subscription() {
  return () => {};
}

function has_auth_revision(value: unknown): value is { instance_id: string; revision: number } {
  return (
    is_json_record(value) &&
    typeof value.instance_id === "string" &&
    value.instance_id !== "" &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0
  );
}

/** 每种登录方式分别保存快照和订阅者。 */
function auth_store<T extends { instance_id: string; revision: number }>(
  account_changed?: (previous: T, next: T) => boolean,
) {
  let snapshot: T | null = null;
  const listeners = new Set<() => void>();

  /** HTTP 回包与 SSE 使用同一账户及授权摘要，迟到回包不能覆盖新结果。 */
  function apply(next: T): boolean {
    if (!has_auth_revision(next)) return false;
    if (snapshot?.instance_id === next.instance_id) {
      if (snapshot.revision > next.revision) return false;
      // 授权进度和 ACP 连接状态都推进修订，只有 CLI 改写的账户文件能在同一修订下变化。
      if (snapshot.revision === next.revision && !account_changed?.(snapshot, next)) return false;
    }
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
  function useSnapshot(enabled = true): T | null {
    return useSyncExternalStore(enabled ? subscribe : skip_subscription, () =>
      enabled ? snapshot : null,
    );
  }
  return {
    apply,
    useSnapshot,
    reset: () => {
      snapshot = null;
    },
  };
}
const {
  apply: apply_model_auth_snapshot,
  useSnapshot: useModelAuthSnapshot,
  reset: reset_chatgpt,
} = auth_store<ChatGPTAuthSnapshot>(
  (previous, next) => previous.connected !== next.connected || previous.email !== next.email,
);
const {
  apply: apply_antigravity_auth_snapshot,
  useSnapshot: useAntigravityAuthSnapshot,
  reset: reset_antigravity,
} = auth_store<AntigravityAuthSnapshot>();

export {
  apply_model_auth_snapshot,
  useModelAuthSnapshot,
  apply_antigravity_auth_snapshot,
  useAntigravityAuthSnapshot,
};
export function reset_model_auth_for_tests() {
  reset_chatgpt();
  reset_antigravity();
}
