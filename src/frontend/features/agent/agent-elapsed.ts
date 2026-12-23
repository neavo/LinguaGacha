import { useEffect, useState } from "react";

/** 运行条目持有单个本地时钟；已结束轮次按后端时间冻结。 */
export function useAgentElapsed(started_at: number, running: boolean, ended_at?: number): string {
  const [now, set_now] = useState(Date.now); // 本地秒级时钟快照，仅运行中递增

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => set_now(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);

  return format_elapsed((running ? now : (ended_at ?? started_at)) - started_at);
}

/** 持续时间统一为紧凑、与语言无关的时分秒片段。 */
function format_elapsed(milliseconds: number): string {
  const total_seconds = Math.max(0, Math.floor(milliseconds / 1_000)); // 倒流时钟夹紧至 0s
  const hours = Math.floor(total_seconds / 3_600);
  const minutes = Math.floor((total_seconds % 3_600) / 60);
  const seconds = total_seconds % 60;
  if (hours > 0) {
    return `${hours.toString()}h ${minutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
  }
  return minutes > 0
    ? `${minutes.toString()}m ${seconds.toString().padStart(2, "0")}s`
    : `${seconds.toString()}s`;
}
