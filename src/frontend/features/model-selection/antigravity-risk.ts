const ANTIGRAVITY_PROVIDER_ID = "antigravity"; // Antigravity 预设供应商的固定标识

let pending_resolve: ((confirmed: boolean) => void) | null = null; // 同一时刻仅挂起一个反重力风险确认回调
const listeners = new Set<() => void>(); // 订阅弹窗开关状态的宿主监听器集合

/** 通知弹窗宿主订阅方刷新开关状态。 */
function notify_listeners(): void {
  for (const listener of listeners) listener();
}

/** 注册弹窗开关订阅并返回退订句柄。 */
export function subscribe_antigravity_risk(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 读取当前是否存在待用户确认的反重力风险请求。 */
export function is_antigravity_risk_open(): boolean {
  return pending_resolve !== null;
}

/** 先清空挂起状态再结算调用方，防止重入回调读到陈旧状态。 */
export function settle_antigravity_risk(confirmed: boolean): void {
  const resolve = pending_resolve;
  if (resolve === null) return;
  pending_resolve = null;
  notify_listeners();
  resolve(confirmed);
}

/** 仅在目标槽位从其他供应商（或空/跟随态）切入 Antigravity 时要求确认。 */
export function should_confirm_antigravity_risk(
  current_provider_id: string | null | undefined,
  next_provider_id: string | null | undefined,
): boolean {
  return (
    next_provider_id === ANTIGRAVITY_PROVIDER_ID && current_provider_id !== ANTIGRAVITY_PROVIDER_ID
  );
}

/** 弹出可取消的反重力风险确认框，用户确认返回 true，取消或重入返回 false。 */
export function confirm_antigravity_risk(): Promise<boolean> {
  if (pending_resolve !== null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    pending_resolve = resolve;
    notify_listeners();
  });
}
