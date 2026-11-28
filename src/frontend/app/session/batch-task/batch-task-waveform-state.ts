export const TASK_WAVEFORM_SAMPLE_INTERVAL_MS = 500;
export const TASK_WAVEFORM_VISIBLE_POINTS = 96;
const SPEED_WINDOW_MS = 2_000; // 以短窗口平滑请求集中结算造成的波动。

type WaveformObservation = Readonly<{ time: number; tokens: number }>;

export type BatchTaskWaveformState = Readonly<{
  observations: readonly WaveformObservation[];
  history: readonly number[];
}>;

/** 仅采样短窗口瞬时速率供波形图展示起伏；外显与侧栏均速由 `batch_task_metrics` 统一提供。 */
export function sample_batch_task_waveform(
  previous: BatchTaskWaveformState | undefined,
  observation: WaveformObservation,
): BatchTaskWaveformState {
  const observations = [
    ...(previous?.observations.filter(({ time }) => time >= observation.time - SPEED_WINDOW_MS) ??
      []),
    observation,
  ];
  const baseline = observations[0]!;
  const elapsed = (observation.time - baseline.time) / 1_000;
  const speed = elapsed > 0 ? (observation.tokens - baseline.tokens) / elapsed : 0;
  return {
    observations,
    history: [...(previous?.history ?? []), speed].slice(-TASK_WAVEFORM_VISIBLE_POINTS),
  };
}
