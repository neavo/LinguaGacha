import { useSyncExternalStore } from "react";
import { is_json_record } from "@domain/json";
import { LLM_SELECTION_TARGETS, type ModelSelection } from "@domain/model";
import type { AntigravityAuthSnapshot, ChatGPTAuthSnapshot } from "@shared/model-auth";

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
      if (snapshot.revision === next.revision && !account_changed?.(snapshot, next)) {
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
  function useSnapshot(enabled = true): T | null {
    return useSyncExternalStore(enabled ? subscribe : skip_subscription, () =>
      enabled ? snapshot : null,
    );
  }

  /** 清空当前快照，供测试隔离用例状态。 */
  function reset() {
    snapshot = null;
  }

  return { apply, useSnapshot, reset };
}

// 授权进度推进修订，只有 CLI 改写的账户文件能在同一修订下变化。
const chatgpt_store = auth_store<ChatGPTAuthSnapshot>(
  (previous, next) => previous.connected !== next.connected || previous.email !== next.email,
); // ChatGPT OAuth 账户授权状态仓库
const antigravity_store = auth_store<AntigravityAuthSnapshot>(); // Antigravity ACP 连接状态仓库

let antigravity_slot_selected: boolean | null = null; // 任一 LLM 用途槽是否指向 antigravity；null 表示尚未同步
const slot_listeners = new Set<() => void>(); // 订阅反重力槽位占用变更的监听器集合

/** 订阅反重力槽位占用信号，供全局风险确认框监听。 */
function subscribe_slot_selected(listener: () => void) {
  slot_listeners.add(listener);
  return () => {
    slot_listeners.delete(listener);
  };
}

/** 检查当前 LLM 用途槽中是否包含 Antigravity 供应商下的模型。 */
export function has_antigravity_in_selection(
  selection: ModelSelection,
  models: ReadonlyArray<Readonly<{ id: string; provider_id: string }>>,
): boolean {
  const selected_ids = LLM_SELECTION_TARGETS.map((usage) => selection[usage]).filter(
    (id): id is string => id !== null && id !== "",
  );
  return (
    selected_ids.length > 0 &&
    models.some((model) => model.provider_id === "antigravity" && selected_ids.includes(model.id))
  );
}

/** 选模与模型页每次拿到权威快照后同步反重力占用状态，避免重复轮询。 */
export function sync_antigravity_slot_selected(selected: boolean): void {
  if (antigravity_slot_selected === selected) return;
  antigravity_slot_selected = selected;
  for (const listener of slot_listeners) listener();
}

/** 读取当前是否有用途槽选中了 Antigravity 模型。 */
export function useAntigravitySlotSelected(enabled = true): boolean | null {
  return useSyncExternalStore(enabled ? subscribe_slot_selected : skip_subscription, () =>
    enabled ? antigravity_slot_selected : null,
  );
}

export const apply_model_auth_snapshot = chatgpt_store.apply;
export const useModelAuthSnapshot = chatgpt_store.useSnapshot;
export const apply_antigravity_auth_snapshot = antigravity_store.apply;
export const useAntigravityAuthSnapshot = antigravity_store.useSnapshot;

/** 清空模块级账户与槽位快照，供测试隔离用例状态。 */
export function reset_model_auth_for_tests() {
  chatgpt_store.reset();
  antigravity_store.reset();
  antigravity_slot_selected = null;
}
