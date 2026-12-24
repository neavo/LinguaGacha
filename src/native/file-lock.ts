import lockfile from "proper-lockfile";
import { setTimeout as delay } from "node:timers/promises";

type RetryPolicy = { retries: number; minTimeout: number; maxTimeout: number };

/** 只对占用退避。锁目标可以尚未创建，取得后由调用方负责释放。 */
export async function acquire_file_lock(
  target: string,
  policy: RetryPolicy,
): Promise<() => Promise<void>> {
  let timeout = policy.minTimeout;
  for (let attempt = 0; ; attempt++) {
    try {
      return await lockfile.lock(target, { realpath: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= policy.retries)
        throw error;
      await delay(timeout);
      timeout = Math.min(timeout * 2, policy.maxTimeout);
    }
  }
}

/** 整个操作持锁，释放失败时仍向调用方报告错误。 */
export async function with_file_lock<T>(
  target: string,
  policy: RetryPolicy,
  operation: () => T | Promise<T>,
): Promise<T> {
  const release = await acquire_file_lock(target, policy);
  try {
    return await operation();
  } finally {
    await release();
  }
}
