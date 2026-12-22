import { expect, it, vi } from "vitest";

import type { AgentQuestion } from "../../shared/agent";
import { AgentQuestionCoordinator } from "./agent-question";

const question: AgentQuestion = {
  prompt: "选择范围",
  options: [
    { id: "safe", label: "安全范围" },
    { id: "all", label: "完整范围" },
  ],
};

it("只接受当前问题的有效回答，区分用户取消、运行中止和会话关闭", async () => {
  const coordinator = new AgentQuestionCoordinator(() => {});
  const controller = new AbortController();
  const opt = coordinator.wait_for_answer("q1", question, controller.signal);
  expect(() => coordinator.wait_for_answer("busy", question)).toThrow(
    expect.objectContaining({ code: "runtime.busy" }),
  );
  expect(() =>
    coordinator.resolve_question({ id: "old", response: { kind: "option", optionId: "safe" } }),
  ).toThrow(expect.objectContaining({ code: "runtime.busy" }));
  expect(() =>
    coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "unknown" } }),
  ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "all" } });
  expect(coordinator.read_pending()).toBeNull();
  await expect(opt).resolves.toEqual({ outcome: "selected", optionId: "all" });

  const custom = coordinator.wait_for_answer("q2", question);
  controller.abort(); // 上一轮的取消不能影响新问题。
  coordinator.resolve_question({ id: "q2", response: { kind: "custom", text: "  按章节  " } });
  await expect(custom).resolves.toEqual({ outcome: "custom", text: "按章节" });

  const cancelled = coordinator.wait_for_answer("q3", question);
  coordinator.resolve_question({ id: "q3", response: { kind: "cancel" } });
  await expect(cancelled).resolves.toEqual({ outcome: "cancelled" });

  const run = new AbortController();
  const interrupted = coordinator.wait_for_answer("q4", question, run.signal);
  run.abort();
  await expect(interrupted).rejects.toBe(run.signal.reason);

  const reset_pending = coordinator.wait_for_answer("q5", question);
  coordinator.reset();
  await expect(reset_pending).rejects.toThrow(
    expect.objectContaining({ code: "runtime.cancelled" }),
  );
});

it("无人值守模式不挂起，直接采纳推荐首项且不进入待决状态", async () => {
  const changed = vi.fn();
  const coordinator = new AgentQuestionCoordinator(changed, true);
  await expect(coordinator.wait_for_answer("q1", question)).resolves.toEqual({
    outcome: "selected",
    optionId: "safe",
  });
  expect(changed).not.toHaveBeenCalled();

  const aborted = new AbortController();
  aborted.abort(new Error("stopped"));
  expect(() => coordinator.wait_for_answer("q2", question, aborted.signal)).toThrow("stopped");
});
