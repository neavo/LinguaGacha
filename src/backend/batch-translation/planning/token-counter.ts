import { count_text_tokens } from "../../llm/token-counter";
const TOKEN_COUNT_TIME_SLICE_MS = 8;

/** 线程和显式同进程执行共用计数循环；条目保持完整，时间片之间响应取消。 */
export async function count_token_batch(
  texts: readonly string[],
  signal: AbortSignal,
): Promise<number[]> {
  const counts: number[] = [];
  let deadline = performance.now() + TOKEN_COUNT_TIME_SLICE_MS;
  for (const text of texts) {
    signal.throwIfAborted();
    counts.push(count_text_tokens(text));
    if (performance.now() >= deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      deadline = performance.now() + TOKEN_COUNT_TIME_SLICE_MS;
    }
  }
  signal.throwIfAborted();
  return counts;
}
