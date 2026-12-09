import { describe, expect, it, vi } from "vitest";

import type { AgentQuestion } from "../../shared/agent";
import { AgentDecisionCoordinator } from "./agent-decision";

const question: AgentQuestion = {
  prompt: "选择范围",
  options: [
    { id: "safe", label: "安全范围" },
    { id: "all", label: "完整范围" },
  ],
};

describe("AgentDecisionCoordinator", () => {
  it("问题决策支持选项、裁剪自定义文本与取消，拒绝过期身份与无效答案并在 reset 时取消", async () => {
    const on_change = vi.fn();
    const coordinator = new AgentDecisionCoordinator(on_change);

    const opt = coordinator.wait_for_question("q1", question, undefined);
    expect(coordinator.read_pending()).toMatchObject({ kind: "question", id: "q1" });
    expect(() =>
      coordinator.resolve_question({ id: "old", response: { kind: "option", optionId: "safe" } }),
    ).toThrow(expect.objectContaining({ code: "runtime.busy" }));
    expect(() =>
      coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "unknown" } }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    coordinator.resolve_question({ id: "q1", response: { kind: "option", optionId: "all" } });
    expect(coordinator.read_pending()).toBeNull();
    await expect(opt).resolves.toEqual({ outcome: "selected", optionId: "all" });

    const custom = coordinator.wait_for_question("q2", question, undefined);
    coordinator.resolve_question({ id: "q2", response: { kind: "custom", text: "  按章节  " } });
    await expect(custom).resolves.toEqual({ outcome: "custom", text: "按章节" });

    const cancelled = coordinator.wait_for_question("q3", question, undefined);
    coordinator.resolve_question({ id: "q3", response: { kind: "cancel" } });
    await expect(cancelled).resolves.toEqual({ outcome: "cancelled" });

    const reset_pending = coordinator.wait_for_question("q4", question, undefined);
    coordinator.reset();
    await expect(reset_pending).rejects.toThrow(
      expect.objectContaining({ code: "runtime.cancelled" }),
    );
    expect(on_change).toHaveBeenCalledTimes(8);
  });

  it("写入授权拒绝非法裁决与重复裁决并原子结束等待", async () => {
    const coordinator = new AgentDecisionCoordinator(() => undefined);
    const result = coordinator.wait_for_write_approval(
      "write-1",
      {
        items: 1,
        glossary: 0,
        textPreserve: 0,
        preReplacement: 0,
        postReplacement: 0,
        files: 0,
        knowledge: 0,
        prompts: 0,
      },
      undefined,
    );
    expect(() =>
      coordinator.resolve_write_approval({ id: "write-1", decision: "allow_session" }),
    ).toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    expect(coordinator.read_pending()?.id).toBe("write-1");
    coordinator.resolve_write_approval({ id: "write-1", decision: "allow_once" });
    expect(coordinator.read_pending()).toBeNull();
    await expect(result).resolves.toBe("allow_once");
    expect(() => coordinator.resolve_write_approval({ id: "write-1", decision: "reject" })).toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
  });
});
