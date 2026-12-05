import { useSyncExternalStore } from "react";
import { is_json_record } from "@domain/json";
import type { ChatGPTAuthSnapshot } from "@shared/model-auth";

let snapshot: ChatGPTAuthSnapshot | null = null; // 当前主窗口持有的最新账户授权快照
const listeners = new Set<() => void>(); // 订阅快照变更的渲染监听器集合

/** 禁用订阅时提供稳定空函数，避免 useSyncExternalStore 反复重绑。 */
function skip_subscription() {
  return () => {};
}

/** 校验快照携带有效的后端实例身份与非负修订号。 */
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

/** HTTP 回包与 SSE 使用同一账户及授权摘要，迟到回包不能覆盖新结果。 */
export function apply_model_auth_snapshot(next: ChatGPTAuthSnapshot): boolean {
  if (!has_auth_revision(next)) return false;
  if (snapshot?.instance_id === next.instance_id) {
    if (snapshot.revision > next.revision) return false;
    // 授权进度推进修订，只有 CLI 改写的账户文件能在同一修订下变化。
    if (
      snapshot.revision === next.revision &&
      snapshot.connected === next.connected &&
      snapshot.email === next.email
    ) {
      return false;
    }
  }
  snapshot = next;
  for (const listener of listeners) listener();
  return true;
}

/** 注册快照变更监听器并返回退订句柄。 */
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 同一状态仓库共用稳定的订阅入口，页面重绘时无需重新订阅。 */
export function useModelAuthSnapshot(enabled = true): ChatGPTAuthSnapshot | null {
  return useSyncExternalStore(enabled ? subscribe : skip_subscription, () =>
    enabled ? snapshot : null,
  );
}

/** 清空模块级账户快照，供测试隔离用例状态。 */
export function reset_model_auth_for_tests() {
  snapshot = null;
}
