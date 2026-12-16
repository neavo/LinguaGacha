import type { ProjectChangeSignalSource } from "./project-change-signal-store";
import { useContext, useSyncExternalStore } from "react";

import {
  DesktopStateContext,
  DesktopStateStoresContext,
} from "@frontend/app/state/desktop-state-context";

/** 主窗口会话与设置统一从当前 Provider 读取。 */
export function useDesktopState() {
  const context_value = useContext(DesktopStateContext);

  if (context_value === null) {
    throw new Error("useDesktopState must be used inside DesktopStateProvider.");
  }

  return context_value;
}

/** 高频快照统一从稳定 stores context 取源，避免主 DesktopStateContext 被动刷新。 */
function useDesktopStateStores() {
  const stores = useContext(DesktopStateStoresContext);
  if (stores === null) throw new Error("Desktop state stores require a Provider.");
  return stores;
}

/** 只订阅运行活动，避免设置更新触发刷新。 */
export function useRuntimeSnapshot() {
  const store = useDesktopStateStores().runtime;
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** 只订阅项目 section 变更信号。 */
export function useProjectChangeSignal() {
  const store = useProjectChangeSignalSource();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** 返回稳定的只读变更源，供生命周期消费者同步处理每次发布。 */
export function useProjectChangeSignalSource(): ProjectChangeSignalSource {
  return useDesktopStateStores().projectChange;
}

/** 公共进度与停止始终消费后端同一批次。 */
export function useBatchTaskSnapshot() {
  const store = useDesktopStateStores().batch_task;
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** 工作区一次读取任务快照及对应的展示时钟和波形。 */
export function useBatchTaskSample() {
  const store = useDesktopStateStores().batch_task;
  return useSyncExternalStore(store.subscribeSample, store.getSample);
}
