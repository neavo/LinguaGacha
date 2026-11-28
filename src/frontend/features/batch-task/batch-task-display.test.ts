import { expect, it } from "vitest";
import { build_batch_task_summary_display } from "./batch-task-display";

it("摘要随批次组合切换状态，活跃时复用累计平均速度", () => {
  const summary = (kind: "translation" | "request" | "mixed" | null, stopping = false) =>
    build_batch_task_summary_display({ kind, stopping, average_speed: 12 }, (key) => key);
  expect(summary("translation")).toMatchObject({
    status_text: "batch_translation.summary.translation.running",
    speed_text: "12.00 T/s",
  });
  expect(summary("request").status_text).toBe("batch_translation.summary.request.running");
  expect(summary("mixed", true).status_text).toBe("batch_translation.summary.mixed.stopping");
  expect(summary(null).speed_text).toBeNull();
});
