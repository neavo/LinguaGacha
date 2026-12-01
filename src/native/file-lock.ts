import lockfile from "proper-lockfile";
import { setTimeout as delay } from "node:timers/promises";

type RetryPolicy = { retries: number; minTimeout: number; maxTimeout: number };

/** 锁目标可尚未创建。仅对占用重试，逐次退避，避免模型准备锁一次分配全部重试计时。 */
export async function with_file_lock<T>(
  target: string,
  policy: RetryPolicy,
  operation: () => T | Promise<T>,
): Promise<T> {
  let timeout = policy.minTimeout;
  for (let attempt = 0; ; attempt++) {
    let release;
    try {
      release = await lockfile.lock(target, { realpath: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= policy.retries)
        throw error;
      await delay(timeout);
      timeout = Math.min(timeout * 2, policy.maxTimeout);
      continue;
    }
    try {
      return await operation();
    } finally {
      await release();
    }
  }
}
