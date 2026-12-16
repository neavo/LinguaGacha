import {
  generated_batch_task_tokens,
  type BatchTaskActivity,
  type BatchTaskListSnapshot,
  type BatchTranslationCompletion,
} from "@domain/batch-task";
import { empty_batch_task_list_snapshot } from "@shared/batch-task";

export const TASK_WAVEFORM_SAMPLE_INTERVAL_MS = 500;
export const TASK_WAVEFORM_VISIBLE_POINTS = 96; // 采样历史与画布列数共用上限。
const SPEED_WINDOW_MS = 2_000; // 平滑请求集中结算造成的波动。

type BatchTaskSample = Readonly<{
  snapshot: BatchTaskListSnapshot;
  now_seconds: number;
  waveform_history: readonly number[];
}>;

/** 工程切到后台时继续采样，普通快照订阅者只接收任务更新。 */
export function createBatchTaskSnapshotStore() {
  let sample: BatchTaskSample = {
    snapshot: empty_batch_task_list_snapshot(),
    now_seconds: 0,
    waveform_history: [],
  };
  let observations: { time: number; tokens: number }[] = []; // 仅保留短窗内的累计生成量。
  let timer: number | undefined;
  let disposed = false;
  let observed_run_id: string | undefined; // 重连只交接本次打开期间见过的独立翻译。
  let handled_run_id: string | undefined; // 启动回包和事件可能携带同一份回执。
  let completion: BatchTranslationCompletion | null = null;
  const listeners = new Set<() => void>();
  const sample_listeners = new Set<() => void>();

  /** 波形用单调时钟计算短窗速率，累计均速则需要与后端开始时间对齐。 */
  function sample_waveform(activity: BatchTaskActivity): void {
    const time = performance.now();
    const tokens = generated_batch_task_tokens(activity.usage);
    observations = observations.filter((point) => point.time >= time - SPEED_WINDOW_MS);
    const baseline = observations[0];
    observations.push({ time, tokens });
    const speed =
      baseline && time > baseline.time
        ? ((tokens - baseline.tokens) * 1_000) / (time - baseline.time)
        : 0;
    sample = {
      snapshot: sample.snapshot,
      now_seconds: Date.now() / 1_000,
      waveform_history: [...sample.waveform_history, speed].slice(-TASK_WAVEFORM_VISIBLE_POINTS),
    };
  }

  /** 同一活动的回包只刷新展示时间，避免事件密度改变波形的时间尺度。 */
  function update_sample(snapshot: BatchTaskListSnapshot): void {
    const { activity } = snapshot;
    if (activity?.id === sample.snapshot.activity?.id) {
      sample = { ...sample, snapshot, now_seconds: activity ? Date.now() / 1_000 : 0 };
      return;
    }

    window.clearInterval(timer);
    timer = undefined;
    observations = [];
    sample = { snapshot, now_seconds: 0, waveform_history: [] };
    if (!activity) return;
    sample_waveform(activity); // 首次观测作为下一次采样的基线。
    timer = window.setInterval(() => {
      sample_waveform(sample.snapshot.activity!); // 活动切换前会清除定时器，每次读取最新用量。
      for (const listener of sample_listeners) listener();
    }, TASK_WAVEFORM_SAMPLE_INTERVAL_MS);
  }

  return {
    getSnapshot: () => sample.snapshot, // 采样期间保持引用稳定。
    getSample: () => sample, // 快照、时钟和波形一起交给工作区。
    /** 完成通知和导出只消费一次回执。 */
    takeTranslationCompletion: () => {
      const pending = completion;
      completion = null;
      return pending;
    },
    /** 只订阅后端快照和翻译回执。 */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 工作区还需要在两次快照之间刷新速度和耗时。 */
    subscribeSample: (listener: () => void) => {
      sample_listeners.add(listener);
      return () => sample_listeners.delete(listener);
    },
    /** 较旧的启动回包仍可确认受理身份，但不能回退已收到的快照。 */
    applySnapshot: (next: BatchTaskListSnapshot, accepted_run_id?: string) => {
      if (disposed) return; // 工程关闭前发出的请求仍可能回包，不能重新启动采样。
      const { snapshot } = sample;
      const newer = next.revision > snapshot.revision || snapshot.project_path === "";
      const current = newer ? next : snapshot;
      const receipt = current.last_translation;
      const accepted_completion =
        receipt !== null &&
        receipt.run_id !== handled_run_id &&
        (receipt.run_id === observed_run_id || receipt.run_id === accepted_run_id);

      observed_run_id =
        current.tasks.find((task) => task.kind === "translation" && task.source === "standalone")
          ?.run_id ?? observed_run_id;
      if (!newer && !accepted_completion) return;
      // 仅补交回执时也要更新快照引用，让会话消费完成通知。
      update_sample(newer ? structuredClone(next) : { ...snapshot });
      if (accepted_completion) {
        completion = sample.snapshot.last_translation;
        handled_run_id = receipt.run_id;
      }
      for (const listener of listeners) listener();
      for (const listener of sample_listeners) listener();
    },
    /** 工程打开周期结束后停止后台采样。 */
    dispose: () => {
      disposed = true;
      window.clearInterval(timer);
      listeners.clear();
      sample_listeners.clear();
    },
  };
}
